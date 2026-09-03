// Build the portable GenClip Studio folder for macOS.
//
//   node mac/tools/build-portable-mac.mjs           build into dist/GenClipStudio-mac
//   node mac/tools/build-portable-mac.mjs --verify  check an existing build, change nothing
//   node mac/tools/build-portable-mac.mjs --dry-run plan + module graph only (runs on any OS)
//
// The output is a folder holding a real, double-clickable "GenClip Studio.app"
// that runs on a Mac with no Node, no npm install and no Electron on the
// machine — the mac counterpart of dist/GenClipStudio on Windows.
//
// This is a SEPARATE script from tools/build-portable.mjs rather than a platform
// branch inside it. The two builds barely overlap in mechanics: one renames an
// .exe and patches its PE resource section, the other reshapes an .app bundle,
// its Info.plist, its four helper apps and its code signature. Interleaving them
// would produce a script where most lines are dead on the machine reading them.
// The one thing they genuinely share — "which files does this app actually
// need" — is imported rather than copied, so a new module or a new dynamic
// import is picked up by both builds at once.
//
// What deliberately does NOT ship: tools/ and mac/tools/ (build-time only),
// server/fake-extension.mjs (a test double), node_modules/ (the app has zero
// runtime dependencies) and Electron's default_app.asar.

import { execFileSync } from "node:child_process";
import {
  chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// The Windows build owns the import-graph walk; both builds must agree on it or
// one of them ships a file the other knows is dead. It is guarded against
// running its own main() when imported, so this costs nothing.
import { moduleGraph } from "../../tools/build-portable.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const MAC = join(ROOT, "mac");
const DIST = join(ROOT, "dist");
const OUT = join(DIST, "GenClipStudio-mac");

const APP_NAME = "GenClip Studio";
const BUNDLE = join(OUT, `${APP_NAME}.app`);
const CONTENTS = join(BUNDLE, "Contents");
const RESOURCES = join(CONTENTS, "Resources");
const APP = join(RESOURCES, "app");
const FRAMEWORKS = join(CONTENTS, "Frameworks");
const PLIST = join(CONTENTS, "Info.plist");
const BUNDLE_ID = "com.bmkode.genclip";
const ICNS = "GenClipStudio.icns";

const ELECTRON_APP = join(ROOT, "node_modules", "electron", "dist", "Electron.app");
const ELECTRON_EXE = join(ELECTRON_APP, "Contents", "MacOS", "Electron");

/** node's name for an architecture -> lipo's name for the same one. */
const LIPO_NAME = { arm64: "arm64", x64: "x86_64" };

// The mac entry point. Everything mac-shaped lives behind it; it imports the
// shared electron/main.js, so the graph walk reaches the whole app from here.
const ENTRY = join("mac", "app", "main-mac.js");

// Where the operator's settings/queue/API keys live when the folder is kept
// whole. mac/app/main-mac.js looks for exactly this name beside the .app.
const DATA_DIR_NAME = "GenClipStudio-Data";

// Folders copied whole into Resources/app. Data, not code — the import walk
// cannot see them, so they are listed with what breaks when one goes missing.
const ASSET_DIRS = [
  // The UI itself. Loaded over HTTP from the bridge, never imported.
  { from: "web", required: ["index.html", "app.js", "styles.css"] },
  // Window icon on Windows; here it is carried only so the shared code that
  // points at it still finds a file (macOS takes its icon from the bundle).
  { from: "assets", required: ["genclip.ico"] },
  // เสียงจากระบบ — the default music mode reads this folder. An empty one means
  // every merge renders without music, which is a warning here rather than a
  // failure: the operator's own audio is not in the repo by design.
  { from: "sound", required: ["README.md"], wantAudio: true },
];

// Copied next to the .app rather than inside it: the operator has to point
// chrome://extensions at this folder, and nobody finds it inside a bundle.
const SIDECAR = { from: join("mac", "extension"), to: "extension" };

// Optional — large, fetched separately (mac/get-ffmpeg-mac.command), and the app
// degrades with a clear message rather than crashing when it is absent.
const OPTIONAL_DIRS = [
  { from: join("lib", "ffmpeg"), to: join("lib", "ffmpeg"), note: "ffmpeg/ffprobe (mac/get-ffmpeg-mac.command)" },
];

const CODE_EXT = new Set([".js", ".mjs", ".cjs"]);
const AUDIO_EXT = [".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"];

// Chromium's helper processes. Electron finds them by the main bundle's
// CFBundleName, so renaming the app without renaming these leaves the renderer
// launching out of a path that reads "Electron" in Activity Monitor — and, on
// the Electron versions where the fallback lookup was dropped, not launching at
// all. Suffix -> bundle-id tail.
const HELPERS = [
  { suffix: "", id: "helper" },
  { suffix: " (GPU)", id: "helper.gpu" },
  { suffix: " (Plugin)", id: "helper.plugin" },
  { suffix: " (Renderer)", id: "helper.renderer" },
];

const args = process.argv.slice(2);
const verifyOnly = args.includes("--verify");
const dryRun = args.includes("--dry-run");
const skipSign = args.includes("--no-sign");

// --target-arch=x64|arm64 asserts which Mac the finished .app is for.
//
// Nothing here compiles: the build unpacks Electron's own prebuilt runtime and
// copies our .js files in beside it, so an Apple Silicon machine can assemble
// the Intel bundle perfectly well — `npm_config_arch=x64 npm install` is what
// decides which runtime lands in node_modules, and this flag exists to CHECK
// that it did. Without it a mistyped env var silently produces two identical
// arm64 builds under two different names, and nobody finds out until an Intel
// Mac refuses to open one of them.
const TARGET_ARCH = (args.find((a) => a.startsWith("--target-arch=")) || "").split("=")[1] || "";
if (TARGET_ARCH && !LIPO_NAME[TARGET_ARCH]) {
  console.error(`\n  [x] --target-arch ต้องเป็น arm64 หรือ x64 ไม่ใช่ "${TARGET_ARCH}"\n`);
  process.exit(1);
}

const problems = [];
const warnings = [];
const fail = (msg) => problems.push(msg);
const warn = (msg) => warnings.push(msg);

// ── shell ───────────────────────────────────────────────────────────────────
function run(cmd, cmdArgs) {
  try {
    return execFileSync(cmd, cmdArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    const detail = String(err.stderr || err.stdout || err.message).trim();
    throw new Error(`${cmd} ${cmdArgs.join(" ")}\n      ${detail}`);
  }
}

const PLIST_BUDDY = "/usr/libexec/PlistBuddy";

/** Set a key, creating it when the stock Info.plist has no such key. PlistBuddy
 *  has no upsert, and `Add` on an existing key is an error, so it is try-then-add
 *  rather than the other way round: every key here exists on the common path. */
function plistSet(file, key, type, value) {
  try {
    run(PLIST_BUDDY, ["-c", `Set :${key} ${JSON.stringify(String(value))}`, file]);
  } catch {
    run(PLIST_BUDDY, ["-c", `Add :${key} ${type} ${JSON.stringify(String(value))}`, file]);
  }
}

function plistGet(file, key) {
  try {
    return run(PLIST_BUDDY, ["-c", `Print :${key}`, file]).trim();
  } catch {
    return "";
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────
/** Every real file under `dir`, symlinks NOT followed.
 *
 *  Not following them is the whole point. An .app is full of them — every
 *  .framework carries `Versions/Current -> A` plus a top-level link per
 *  directory inside it — so a walk that follows links reports the Electron
 *  framework two or three times and the build announces itself as 600 MB when
 *  it is 250. The `sound` shortcut this build creates would double-count too. */
function walkFiles(dir, base = dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) out.push(...walkFiles(abs, base));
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
  return walkFiles(dir).reduce((sum, f) => {
    try { return sum + statSync(join(dir, f)).size; } catch { return sum; }
  }, 0);
}

function requireMac(what) {
  if (process.platform === "darwin") return;
  console.error(`\n  [x] ${what} ต้องรันบน macOS เท่านั้น`);
  console.error("      คัดลอกโปรเจกต์ไปที่เครื่อง Mac แล้วรัน  mac/build-portable-mac.command");
  console.error("      (บน Windows ใช้ --dry-run เพื่อตรวจรายการไฟล์ได้ โดยไม่ต้อง build)\n");
  process.exit(1);
}

/**
 * Which Mac the Electron runtime in node_modules is built for, read from the
 * Mach-O header rather than assumed from this machine.
 *
 * The bundle's architecture is decided at `npm install` time, not here, so the
 * host's own process.arch is the wrong thing to report and a worse thing to
 * trust — under a cross-build they are deliberately different.
 */
function electronArch() {
  let arch;
  try {
    arch = run("/usr/bin/lipo", ["-archs", ELECTRON_EXE]).trim();
  } catch {
    console.error(`\n  [x] อ่านสถาปัตยกรรมของ ${relative(ROOT, ELECTRON_EXE)} ไม่ได้\n`);
    process.exit(1);
  }
  if (TARGET_ARCH && !arch.includes(LIPO_NAME[TARGET_ARCH])) {
    console.error(`\n  [x] ขอ build สำหรับ ${TARGET_ARCH} (${LIPO_NAME[TARGET_ARCH]})`
      + ` แต่ Electron ใน node_modules เป็น ${arch}`);
    console.error("      ลบ node_modules ทิ้งแล้วลงใหม่โดยระบุสถาปัตยกรรม:");
    console.error(`        rm -rf node_modules && npm_config_arch=${TARGET_ARCH} npm install\n`);
    process.exit(1);
  }
  return arch;
}

/** The icon is generated, never committed as a binary nobody can diff — same
 *  rule tools/make-logo.mjs follows on the Windows side. */
function ensureIcon() {
  const icns = join(MAC, "assets", ICNS);
  if (existsSync(icns)) return icns;
  console.log("  [.] ยังไม่มีไอคอน — สร้างจาก mac/tools/make-icns.mjs");
  run(process.execPath, [join(MAC, "tools", "make-icns.mjs")]);
  return icns;
}

// ── the module graph ────────────────────────────────────────────────────────
function graphOrDie() {
  const graph = moduleGraph(ROOT, ENTRY);
  if (graph.missing.length) {
    console.error(`\n  [x] import ชี้ไปยังไฟล์ที่ไม่มีอยู่จริง:\n      ${graph.missing.join("\n      ")}\n`);
    process.exit(1);
  }
  if (graph.external.length) {
    // Zero runtime dependencies is a property worth defending: the moment one
    // appears, "copy the folder and run it" stops being true.
    console.error("\n  [x] มี import จากนอกโปรเจกต์ (portable build ไม่มี node_modules):\n"
      + `      ${graph.external.join("\n      ")}\n`);
    process.exit(1);
  }
  return graph;
}

// ── build ───────────────────────────────────────────────────────────────────
function build(graph) {
  requireMac("การ build");

  if (!existsSync(ELECTRON_APP)) {
    const winDist = join(ROOT, "node_modules", "electron", "dist", "electron.exe");
    console.error(`\n  [x] ไม่พบ ${relative(ROOT, ELECTRON_APP)}`);
    console.error(existsSync(winDist)
      ? "      node_modules ที่มีอยู่เป็นของ Windows — ลบ node_modules แล้วรัน `npm install` ใหม่บน Mac\n"
      : "      รัน `npm install` บนเครื่อง Mac ก่อนแล้วค่อย build ใหม่\n");
    process.exit(1);
  }

  const icns = ensureIcon();
  const arch = electronArch();

  console.log(`\n  ${APP_NAME} — portable build (macOS ${arch}${arch === LIPO_NAME[process.arch] ? "" : `, built on ${process.arch}`})`);
  console.log(`  โมดูลที่ต้องใช้จริง ${graph.files.length} ไฟล์ (คำนวณจาก ${ENTRY})\n`);

  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });

  // 1. The Electron runtime, copied with ditto — cp would resolve or flatten the
  //    symlinks inside every .framework and the result would not launch.
  run("/usr/bin/ditto", [ELECTRON_APP, BUNDLE]);
  rmSync(join(RESOURCES, "default_app.asar"), { force: true });
  const version = readFileSync(join(ROOT, "node_modules", "electron", "dist", "version"), "utf8").trim();
  console.log(`  [1] electron ${version} -> ${APP_NAME}.app`);

  // 2. The executable and the four helper apps take the product's name.
  const stockExe = join(CONTENTS, "MacOS", "Electron");
  if (!existsSync(stockExe)) {
    console.error(`\n  [x] ${relative(OUT, stockExe)} ไม่มีในต้นฉบับ — โครงสร้าง Electron.app`);
    console.error("      เปลี่ยนไปจากที่สคริปต์นี้รู้จัก ตรวจเวอร์ชัน electron ใน package.json\n");
    process.exit(1);
  }
  renameSync(stockExe, join(CONTENTS, "MacOS", APP_NAME));
  for (const { suffix, id } of HELPERS) {
    const fromApp = join(FRAMEWORKS, `Electron Helper${suffix}.app`);
    if (!existsSync(fromApp)) continue;                    // layout differs by version
    const toApp = join(FRAMEWORKS, `${APP_NAME} Helper${suffix}.app`);
    renameSync(fromApp, toApp);
    renameSync(join(toApp, "Contents", "MacOS", `Electron Helper${suffix}`),
      join(toApp, "Contents", "MacOS", `${APP_NAME} Helper${suffix}`));
    const helperPlist = join(toApp, "Contents", "Info.plist");
    plistSet(helperPlist, "CFBundleExecutable", "string", `${APP_NAME} Helper${suffix}`);
    plistSet(helperPlist, "CFBundleName", "string", `${APP_NAME} Helper${suffix}`);
    plistSet(helperPlist, "CFBundleDisplayName", "string", `${APP_NAME} Helper${suffix}`);
    plistSet(helperPlist, "CFBundleIdentifier", "string", `${BUNDLE_ID}.${id}`);
  }
  console.log(`  [2] executable + helper ${HELPERS.length} ตัว -> "${APP_NAME}"`);

  // 3. Info.plist. CFBundleName is not cosmetic here: Electron derives the
  //    helper-app path from it, which is why step 2 had to run first.
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  plistSet(PLIST, "CFBundleExecutable", "string", APP_NAME);
  plistSet(PLIST, "CFBundleName", "string", APP_NAME);
  plistSet(PLIST, "CFBundleDisplayName", "string", APP_NAME);
  plistSet(PLIST, "CFBundleIdentifier", "string", BUNDLE_ID);
  plistSet(PLIST, "CFBundleIconFile", "string", ICNS);
  plistSet(PLIST, "CFBundleShortVersionString", "string", pkg.version);
  plistSet(PLIST, "CFBundleVersion", "string", pkg.version);
  plistSet(PLIST, "LSApplicationCategoryType", "string", "public.app-category.video");
  plistSet(PLIST, "NSHumanReadableCopyright", "string", "BMKode");
  // Already true in Electron's own plist; set explicitly because without it the
  // whole UI renders through a 2x upscaler on a Retina display and every line of
  // Thai text in the app comes out soft.
  plistSet(PLIST, "NSHighResolutionCapable", "bool", "true");
  rmSync(join(RESOURCES, "electron.icns"), { force: true });
  cpSync(icns, join(RESOURCES, ICNS));
  console.log(`  [3] Info.plist + ${ICNS}`);

  // 4. The app's own modules, exactly the ones in the graph.
  for (const rel of graph.files) {
    mkdirSync(join(APP, dirname(rel)), { recursive: true });
    cpSync(join(ROOT, rel), join(APP, rel));
  }
  console.log(`  [4] โมดูล ${graph.files.length} ไฟล์`);

  // 5. package.json, rewritten. Electron reads `main` and `name` from it; the
  //    scripts and devDependencies are build-machine concerns. `main` points at
  //    the mac entry, which is the only line that differs from the Windows build.
  writeFileSync(join(APP, "package.json"), `${JSON.stringify({
    name: pkg.name,
    productName: APP_NAME,
    version: pkg.version,
    private: true,
    description: pkg.description,
    type: pkg.type,
    main: ENTRY.split(sep).join("/"),
  }, null, 2)}\n`, "utf8");

  // 6. Assets.
  for (const { from } of ASSET_DIRS) cpSync(join(ROOT, from), join(APP, from), { recursive: true });
  console.log(`  [5] assets: ${ASSET_DIRS.map((a) => a.from).join(", ")}`);

  // 7. The writable state, OUTSIDE the bundle and beside it, so copying the
  //    folder carries the settings the way the Windows portable folder does.
  //    Resources/app/data still ships empty for the case where someone runs the
  //    modules directly with node; the app itself never writes there on mac.
  mkdirSync(join(APP, "data"), { recursive: true });
  writeFileSync(join(APP, "data", ".gitkeep"), "", "utf8");
  mkdirSync(join(OUT, DATA_DIR_NAME), { recursive: true });
  writeFileSync(join(OUT, DATA_DIR_NAME, "README.txt"), DATA_README, "utf8");

  // 8. ffmpeg, if it has been fetched. The archive's permission bits do not
  //    always survive the copy, and a non-executable ffmpeg fails with EACCES
  //    halfway through the first merge rather than at startup.
  for (const { from, to, note } of OPTIONAL_DIRS) {
    if (existsSync(join(ROOT, from))) {
      cpSync(join(ROOT, from), join(APP, to), { recursive: true });
      for (const name of ["ffmpeg", "ffprobe"]) {
        const bin = join(APP, to, name);
        if (existsSync(bin)) chmodSync(bin, 0o755);
      }
      console.log(`  [6] ${from} (${bytes(dirBytes(join(ROOT, from)))})`);
    } else {
      console.log(`  [6] ข้าม ${from} — ไม่มีในเครื่อง (${note})`);
    }
  }

  // 9. The extension, next to the .app.
  cpSync(join(ROOT, SIDECAR.from), join(OUT, SIDECAR.to), { recursive: true });
  console.log("  [7] extension/ (โหลดผ่าน chrome://extensions)");

  // 10. A visible way into the music folder, which is otherwise buried inside the
  //     bundle where nobody would think to look. Relative, so it survives the
  //     folder being copied to another Mac.
  try {
    symlinkSync(join(`${APP_NAME}.app`, "Contents", "Resources", "app", "sound"), join(OUT, "sound"), "dir");
  } catch (err) {
    warn(`สร้าง shortcut ไปโฟลเดอร์ sound ไม่ได้: ${err.message}`);
  }

  writeFileSync(join(OUT, "READ-ME-FIRST.txt"), README, "utf8");

  // 11. Signature LAST — every rename and every copy above invalidates it.
  //     Apple Silicon refuses to run an arm64 binary with no valid signature at
  //     all, and the stock ad-hoc one stops matching the moment the executable is
  //     renamed, so this is not optional there. Quarantine is stripped in the
  //     same step: the folder was produced locally, it was never downloaded.
  if (skipSign) {
    console.log("  [8] ข้ามการ sign (--no-sign)");
  } else {
    try {
      run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", BUNDLE]);
      console.log("  [8] ad-hoc code signature");
    } catch (err) {
      warn(`sign ไม่สำเร็จ — บน Mac ชิป Apple แอปจะเปิดไม่ขึ้น: ${err.message}`);
    }
  }
  try { run("/usr/bin/xattr", ["-cr", OUT]); } catch { /* nothing was quarantined */ }

  return graph;
}

// ── verify ──────────────────────────────────────────────────────────────────
function verify(graph) {
  console.log("\n  ตรวจสอบ");

  const exe = join(CONTENTS, "MacOS", APP_NAME);
  if (!existsSync(exe)) fail(`ไม่มีตัวโปรแกรม Contents/MacOS/${APP_NAME}`);
  else if (!(statSync(exe).mode & 0o111)) fail(`Contents/MacOS/${APP_NAME} ไม่มีสิทธิ์รัน (chmod +x)`);
  if (!existsSync(join(RESOURCES, ICNS))) fail(`ไม่มีไอคอน Resources/${ICNS}`);

  // The plist keys the bundle's identity depends on.
  if (process.platform === "darwin" && existsSync(PLIST)) {
    for (const [key, want] of [
      ["CFBundleExecutable", APP_NAME],
      ["CFBundleName", APP_NAME],
      ["CFBundleIdentifier", BUNDLE_ID],
      ["CFBundleIconFile", ICNS],
    ]) {
      const got = plistGet(PLIST, key);
      if (got !== want) fail(`Info.plist ${key} = "${got}" (ต้องเป็น "${want}")`);
    }
    // Electron builds the helper path out of CFBundleName; a mismatch here is
    // the failure where the window opens white and nothing ever renders.
    for (const { suffix } of HELPERS) {
      const helper = join(FRAMEWORKS, `${APP_NAME} Helper${suffix}.app`);
      if (existsSync(join(FRAMEWORKS, `Electron Helper${suffix}.app`))) {
        fail(`helper ยังชื่อ "Electron Helper${suffix}.app" — ไม่ตรงกับ CFBundleName`);
      } else if (existsSync(helper) && !existsSync(join(helper, "Contents", "MacOS", `${APP_NAME} Helper${suffix}`))) {
        fail(`helper ${APP_NAME} Helper${suffix}.app ไม่มีไฟล์รันข้างใน`);
      }
    }
  }

  // Nothing missing: every graph module present in the output.
  for (const rel of graph.files) {
    if (!existsSync(join(APP, rel))) fail(`ขาดโมดูล: ${rel}`);
  }

  // Nothing extra: every code file in Resources/app must be a graph node. This
  // is the half that catches a stale copy left behind by an earlier build, or a
  // module that stopped being imported but kept shipping.
  const wanted = new Set(graph.files);
  for (const rel of walkFiles(APP)) {
    if (!CODE_EXT.has(extname(rel))) continue;
    if (rel.split(sep)[0] === "web") continue;              // browser-side, served over HTTP
    if (!wanted.has(rel)) fail(`ไฟล์เกิน (ไม่มีอะไร import): Resources/app/${rel}`);
  }

  // Assets present and non-empty.
  for (const { from, required = [], wantAudio } of ASSET_DIRS) {
    for (const name of required) {
      if (!existsSync(join(APP, from, name))) fail(`ขาด ${from}/${name}`);
    }
    if (wantAudio) {
      const n = walkFiles(join(APP, from)).filter((f) => AUDIO_EXT.includes(extname(f).toLowerCase())).length;
      if (!n) warn(`${from}/ ไม่มีไฟล์เพลง — โหมด "เสียงจากระบบ" จะเงียบ (ใส่ .mp3 เพิ่มได้ทีหลังที่โฟลเดอร์ sound)`);
    }
  }

  // The extension: manifest plus every file it names. A missing content script
  // is invisible until Shopee silently stops answering.
  const extRoot = join(OUT, SIDECAR.to);
  const manifestPath = join(extRoot, "manifest.json");
  if (!existsSync(manifestPath)) fail("ขาด extension/manifest.json");
  else {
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
      if (!existsSync(join(extRoot, ref))) fail(`extension/manifest.json อ้างถึง ${ref} แต่ไม่มีไฟล์`);
    }
    // The extension's own modules import each other; the manifest only lists the
    // roots, so walk from each one.
    for (const ref of [...refs].filter((r) => r.endsWith(".js"))) {
      for (const m of moduleGraph(extRoot, ref).missing) {
        fail(`extension: ${ref} import ไฟล์ที่ไม่มี — ${m}`);
      }
    }
  }

  // The two protocol files must agree, or the extension scans one port range
  // while the bridge binds another and nothing ever connects.
  const a = readFileSync(join(APP, "shared", "protocol.mjs"), "utf8");
  const b = readFileSync(join(extRoot, "src", "lib", "protocol.js"), "utf8");
  for (const key of ["DEFAULT_PORT", "PORT_SCAN_SPAN", "SERVICE", "PROTOCOL_VERSION"]) {
    const re = new RegExp(`export const ${key} = ([^;]+);`);
    const av = a.match(re)?.[1]?.trim();
    const bv = b.match(re)?.[1]?.trim();
    if (av !== bv) fail(`${key} ไม่ตรงกัน: shared=${av} extension=${bv}`);
  }

  // Drift between the two extension copies. A warning, not a failure: the mac
  // copy is allowed to differ, but only where somebody meant it to.
  for (const rel of extensionDrift()) warn(`mac/extension ต่างจาก extension: ${rel}`);

  // Nothing private rode along.
  for (const where of [join(APP, "data"), join(OUT, DATA_DIR_NAME)]) {
    if (existsSync(join(where, "genclip.json"))) {
      fail(`${relative(OUT, join(where, "genclip.json"))} ของเครื่องนี้ติดไปด้วย (มี API key)`);
    }
  }

  for (const w of warnings) console.log(`      [!] ${w}`);

  if (problems.length) {
    console.log(`\n  [x] ไม่ผ่าน ${problems.length} ข้อ:`);
    for (const p of problems) console.log(`      - ${p}`);
    console.log("");
    process.exit(1);
  }

  console.log(`      โมดูลครบ ${graph.files.length}/${graph.files.length} · ไม่มีไฟล์เกิน · extension ครบ · พอร์ตตรงกัน · bundle ถูกต้อง`);
  console.log(`\n  [OK] เสร็จแล้ว: ${relative(ROOT, OUT)}  (${bytes(dirBytes(OUT))})`);
  console.log(`       ดับเบิลคลิก "${APP_NAME}.app" เพื่อเปิดโปรแกรม\n`);
}

/** Files that exist in both extension copies with different bytes, plus files
 *  present in one and not the other. popup.html is expected to differ — it is
 *  where the launcher is named, and the launcher is not a .bat here. */
const ALLOWED_DRIFT = new Set([join("src", "popup", "popup.html")]);

function extensionDrift() {
  const win = join(ROOT, "extension");
  const mac = join(ROOT, SIDECAR.from);
  if (!existsSync(win) || !existsSync(mac)) return [];
  const out = [];
  const winFiles = new Set(walkFiles(win));
  const macFiles = new Set(walkFiles(mac));
  for (const rel of macFiles) {
    if (ALLOWED_DRIFT.has(rel)) continue;
    if (!winFiles.has(rel)) { out.push(`${rel} (มีเฉพาะฝั่ง mac)`); continue; }
    if (!readFileSync(join(win, rel)).equals(readFileSync(join(mac, rel)))) out.push(rel);
  }
  for (const rel of winFiles) {
    if (!macFiles.has(rel) && !ALLOWED_DRIFT.has(rel)) out.push(`${rel} (ขาดในฝั่ง mac)`);
  }
  return out.sort();
}

// ── the files written into the build ────────────────────────────────────────
const DATA_README = `โฟลเดอร์นี้คือที่เก็บข้อมูลของ GenClip Studio บนเครื่องนี้

  genclip.json   ตั้งค่า / API key / คิวงาน / ประวัติสินค้า
  bridge-port    พอร์ตที่โปรแกรมเปิดอยู่ตอนนี้ (ลบได้ ไม่มีผล)

ตราบใดที่โฟลเดอร์นี้ยังอยู่ข้าง ๆ "GenClip Studio.app" โปรแกรมจะเขียนลงที่นี่
ทำให้ก๊อปทั้งโฟลเดอร์ไปเครื่องอื่นแล้วตั้งค่าติดไปด้วย

ถ้าลากเฉพาะตัวแอปไปไว้ที่อื่น (เช่น /Applications) โปรแกรมจะย้ายไปเขียนที่
  ~/Library/Application Support/GenClip Studio/data
แทนโดยอัตโนมัติ
`;

const README = `GenClip Studio — portable (macOS)
=================================

วิธีใช้
-------
1. เปิดโปรแกรมครั้งแรก: คลิกขวาที่ "${APP_NAME}.app" แล้วเลือก Open
   จากนั้นกด Open ในกล่องที่เด้งขึ้นมาอีกครั้ง
   (แอปนี้ไม่ได้เซ็นด้วย Developer ID ของ Apple ครั้งแรกจึงต้องเปิดแบบนี้
    ครั้งต่อ ๆ ไปดับเบิลคลิกได้ตามปกติ)

   ถ้ายังขึ้นว่า "เสียหาย/เปิดไม่ได้" ให้เปิด Terminal แล้วรัน
     xattr -dr com.apple.quarantine "<ลากโฟลเดอร์นี้มาวาง>"

2. ติดตั้ง Extension ลง Chrome — จำเป็น ไม่มีอันนี้จะดึงข้อมูล Shopee ไม่ได้เลย
   - เปิด chrome://extensions
   - เปิดสวิตช์ "โหมดนักพัฒนาซอฟต์แวร์" (Developer mode) มุมขวาบน
   - กด "โหลดส่วนขยายที่แตกไฟล์แล้ว" (Load unpacked)
   - เลือกโฟลเดอร์ extension ที่อยู่ข้าง ๆ ไฟล์นี้
   - Chrome จะเปิดแท็บ Shopee กับ Shopee Affiliate ให้เอง ปล่อยไว้อย่างนั้น

3. ล็อกอิน Shopee และ Shopee Affiliate ในแท็บที่เปิดขึ้นมา

เก็บไฟล์ไว้ที่ไหน
-----------------
- ตั้งค่า / คิวงาน / API key : ${DATA_DIR_NAME}/genclip.json (ในโฟลเดอร์นี้)
- วิดีโอที่สร้างเสร็จ        : ~/Documents/GenClip Studio/Generated Media
- เพลงประกอบของระบบ         : sound (shortcut ในโฟลเดอร์นี้ ใส่ .mp3 เพิ่มได้)

ย้ายเครื่อง: ก๊อปโฟลเดอร์นี้ทั้งโฟลเดอร์ไปได้เลย ตั้งค่าและคิวงานติดไปด้วย
ถ้าลากเฉพาะ .app ไปไว้ /Applications ตั้งค่าจะย้ายไปอยู่ที่
~/Library/Application Support/GenClip Studio/data แทน

ffmpeg
------
ถ้าตอน build ยังไม่มี ffmpeg ติดมาด้วย โปรแกรมจะหาจาก PATH ให้เอง
ติดตั้งเพิ่มทีหลังได้ด้วย  brew install ffmpeg

พอร์ต
-----
โปรแกรมใช้พอร์ต 24342 ถ้าไม่ว่างจะไล่หาขึ้นไปจนถึง 24362 เอง
Extension ก็ไล่หาในช่วงเดียวกันและตรวจว่าเป็น GenClip จริงก่อนต่อ
จึงไม่ชนกับโปรแกรมอื่นที่ใช้พอร์ตใกล้เคียงกัน

เปิดได้ทีละหน้าต่างเดียว กดเปิดซ้ำจะเด้งหน้าต่างเดิมขึ้นมาแทน
ปิดหน้าต่างแล้วโปรแกรมจะปิดทั้งหมด (Cmd+Q ก็ได้)
`;

// ── main ────────────────────────────────────────────────────────────────────
const graph = graphOrDie();

if (dryRun) {
  console.log(`\n  ${APP_NAME} — dry run (ไม่เขียนไฟล์อะไรเลย)\n`);
  console.log(`  entry            : ${ENTRY}`);
  console.log(`  โมดูล            : ${graph.files.length} ไฟล์`);
  console.log(`  assets           : ${ASSET_DIRS.map((a) => a.from).join(", ")}`);
  console.log(`  extension        : ${SIDECAR.from} -> ${SIDECAR.to}/`);
  console.log(`  ปลายทาง          : ${relative(ROOT, OUT)}/${APP_NAME}.app`);
  const drift = extensionDrift();
  console.log(`  extension drift  : ${drift.length ? drift.join(", ") : "ไม่มี (ตรงกับฝั่ง Windows)"}`);
  console.log("");
  for (const rel of graph.files) console.log(`    ${rel.split(sep).join("/")}`);
  console.log("");
} else if (verifyOnly) {
  if (!existsSync(APP)) {
    console.error(`\n  [x] ยังไม่มี build ที่ ${relative(ROOT, OUT)} — รัน mac/build-portable-mac.command ก่อน\n`);
    process.exit(1);
  }
  verify(graph);
} else {
  verify(build(graph));
}
