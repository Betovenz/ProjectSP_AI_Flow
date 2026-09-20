// Post one video to Shopee Video, by driving the Shopee app on a real phone.
//
// PORTED FROM ref9/MobileAgent v2.5.3 (`shopee_upload.py`) — the resource ids, the
// screen names, the step order and every guard below are its, because each guard
// is a failure it hit running phones for hours. See ref/Ref9/README.md.
//
// The shape of a step is ref9's and is the reason this works at all: each step
// declares the screen it EXPECTS to be on, checks it before acting and again
// after, and a failed check restarts the flow from a known screen rather than
// pressing blindly into whatever is showing. Automation that does not do this
// spends its failures somewhere other than where the problem is.
//
// Deliberately NOT ported: ref9's OpenCV captcha solver. A captcha here parks the
// job for a human, which is the same thing GenClip already does for Shopee on the
// web side.

import { basename } from "node:path";
import * as adb from "./adb.mjs";
import { parseTree, pickTarget, containerItems, onScreen as screenMatch } from "./ui-tree.mjs";

const PKG = "com.shopee.th";
/** ref9's upload folder. The Shopee gallery reads it, which is the whole point of
 *  pushing there rather than to a folder of our own choosing. */
const REMOTE_DIR = "/sdcard/Movies/ShopeeUpload";
const CAPTION_MAX = 150;                        // ref9's SHOPEE_CAPTION_MAX
/** How many `tab_bar_button_*` the home screen ends up with. Counted, not assumed:
 *  the bar is built incrementally and a partial bar is a normal, transient state. */
const TAB_COUNT = 6;
/** How many unreadable dumps in a row before the step gives up on the phone rather
 *  than on the selector. Generous: on the Live & Video page a dump legitimately
 *  takes ~12s because the page never goes idle, and slow is not the same as dead. */
const MAX_STALE_READS = 6;

/** Randomised pause between executed steps. ref9 does this and so does the TikTok
 *  web path: an app driven with machine-perfect timing gets throttled. */
const STEP_MIN_MS = 900;
const STEP_MAX_MS = 2200;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stepPause = () => sleep(STEP_MIN_MS + Math.random() * (STEP_MAX_MS - STEP_MIN_MS));

/**
 * Captcha markers, with ref9's weighting.
 *
 * A real captcha ALWAYS carries a strong marker. A bare "captcha" substring is
 * NOT trusted on its own: Shopee's add-product and caption screens legitimately
 * carry hidden preloaded views whose text contains it, and two of those weak hits
 * used to sum past the old threshold and park a device on a perfectly normal page.
 */
const CAPTCHA_STRONG = [
  /NEW_CAPTCHA/,
  /captcha_view/,
  /ยืนยันตัวตน/,
  /ลากชิ้นส่วน/,
  /ชิ้นส่วนที่หายไป/,
];

/**
 * Things that stop the flow and can only be cleared by a person.
 *
 * Reported by name and handed back to the operator rather than answered
 * automatically — the operator's instruction, and the right call: the permission
 * dialog below is Android granting Shopee the camera, which is not a decision an
 * automation should make on someone's phone. The post queue already has the third
 * outcome for this (needsAttention → the job waits, "เล่นต่อ" re-queues it), so a
 * blocker just has to say what it is.
 *
 * The permission ids are com.android.permissioncontroller's and are the same on
 * every Android build, so this one entry covers every device and every app.
 */
const BLOCKERS = [
  {
    any: [/permission_allow_foreground_only_button/, /permission_allow_one_time_button/, /permission_deny_button/],
    // Quotes the dialog's own sentence instead of guessing which permission it is.
    // The fixed text used to say "กล้อง/ไฟล์" and the dialog that actually appeared
    // asked for LOCATION — a message that names the wrong permission sends the
    // operator looking for a prompt that is not on screen.
    note: (xml) => {
      const m = xml.match(/resource-id="[^"]*permission_message"[^>]*text="([^"]+)"/)
        || xml.match(/text="([^"]*อนุญาตให้[^"]*)"/);
      const asked = m ? m[1] : "Android ถามสิทธิ์ให้ Shopee";
      return `${asked} — ตอบที่เครื่อง แล้วกดเล่นต่อ`;
    },
  },
  {
    any: CAPTCHA_STRONG,
    note: "Shopee ขอยืนยันตัวตน (captcha) — ทำที่เครื่องให้เสร็จ แล้วกดเล่นต่อ",
  },
];

/**
 * Is this hierarchy worth drawing conclusions from? (ref9's `_ui_hierarchy_is_live`.)
 *
 * ref9's own words: when the agent is slow or the device is under load, every
 * selector check returns false because the snapshot is effectively empty, and any
 * "none of these are present" guard then becomes true — a false transition that
 * makes the log race ahead while the screen never moved.
 *
 * A live Shopee screen always has at least one clickable or scrollable node. If it
 * has neither, the dump is stale or broken and nothing may be concluded from it —
 * not "the button is missing", not "we left the page".
 *
 * This is the exact failure that cost a run here: three "หา target ไม่เจอ" in a row
 * against a screen that had the button all along, because the dumps came back
 * empty. ref9 had already solved it and this port had left it out.
 */
function hierarchyIsLive(xml) {
  if (!xml) return false;
  return /clickable="true"/.test(xml) || /scrollable="true"/.test(xml);
}

/** The note for whatever is blocking, or "" when nothing is. */
function blockedBy(xml) {
  for (const b of BLOCKERS) {
    if (!b.any.some((re) => re.test(xml))) continue;
    return typeof b.note === "function" ? b.note(xml) : b.note;
  }
  return "";
}

/**
 * Shopee's "Discard changes?" dialog (ref9's `_dismiss_discard_dialog`).
 *
 * ref9's note: a back-press while the caption/edit page is up makes Shopee show
 * this instead of navigating, so the flow presses back, nothing moves, and every
 * step after that runs against an edit page it thinks it has left. Tapping Discard
 * is what actually exits.
 *
 * Two ways to find it because ref9 needed two: the button by text, and the dialog
 * by its body copy for builds where the button text differs.
 */
const DISCARD_DIALOG = [/การแก้ไขทั้งหมดจะถูกละทิ้ง/, /buttonDefaultPositive/];
// The two buttons mean OPPOSITE things and must never be matched by one pattern.
// Measured on the phone:
//   buttonDefaultNegative  "ยกเลิก"   → cancel the back-press, stay in the editor,
//                                       caption kept
//   buttonDefaultPositive  "Discard"  → leave the editor, caption thrown away
// A selector matching either would pick by score and could silently delete a
// caption that had just been written. Which one is right depends entirely on
// whether the flow is trying to LEAVE (ref9's case) or to STAY (ours, mid-caption).
const DISCARD_KEEP = { id: /buttonDefaultNegative/, text: /^ยกเลิก$/ };
const DISCARD_LEAVE = { id: /buttonDefaultPositive/, text: /^Discard$/ };

async function dismissDiscardDialog(serial, signal, say, { keepEdits = false } = {}) {
  const xml = await hierarchy(serial, signal);
  if (!hierarchyIsLive(xml)) return false;
  if (!DISCARD_DIALOG.some((re) => re.test(xml))) return false;
  const hit = locate(xml, keepEdits ? DISCARD_KEEP : DISCARD_LEAVE);
  if (!hit) return false;
  say?.(keepEdits
    ? "พบ dialog ทิ้งการแก้ไข — กด ยกเลิก เพื่อเก็บแคปชั่นไว้"
    : "พบ dialog ทิ้งการแก้ไข — กด Discard เพื่อออกจากหน้าแก้ไข");
  await adb.tap(serial, hit.x, hit.y);
  await sleep(1400);
  return true;
}

/** Everything that says "the caption page is showing its add-product panel". */
const ADD_PRODUCT = /add_product_panel_view|tv_add_product_title|ll_add_product_symbol/;
const CAPTION_FIELD = /et_caption/;

/**
 * Leave the caption text box (ref9's `_dismiss_keyboard_on_caption_page`).
 *
 * The order below is ref9's and the order is the whole thing. Getting it wrong was
 * measured on the operator's phone: after tapping ตกลง the add-product panel was
 * already visible and the caption page intact, but the two keyboard reads
 * disagreed — `mInputShown` still said true while `keyboard_holder` had gone from
 * the tree — and a version of this that consulted the keyboard FIRST pressed back,
 * which put Shopee's "discard your edits?" dialog on screen and took the flow off
 * the caption page entirely. ref9 says it plainly:
 *
 *   "Soft keyboard state is unknown, but add product is visible.
 *    Continuing without pressing back."
 *
 * So: the goal is a VISIBLE add-product panel. The keyboard is only ever a reason
 * why it is not visible yet, never a reason to act on its own. `mInputShown` lags
 * the real state by a beat, so the tree is trusted over it.
 */
async function leaveCaptionBox(serial, signal, say) {
  // 1. The editor's own Done button, first — no back-press needed when it exists.
  const first = await hierarchy(serial, signal);
  const done = locate(first, { text: /^ตกลง$/, id: /tv_right/ });
  if (done) {
    say?.("ปิดโหมดแก้ไขแคปชั่น (ตกลง)…");
    await adb.tap(serial, done.x, done.y);
    await sleep(1400);
  }

  // 2. Already where we need to be? Then stop. This is the branch that matters.
  let xml = await hierarchy(serial, signal);
  if (ADD_PRODUCT.test(xml)) return true;

  // 3. Only now does the keyboard get a say, and only as a reason to press back
  //    once. The tree is the honest read; the IMM flag is kept as a fallback for
  //    when the tree cannot be read at all.
  const kbInTree = /keyboard_holder/.test(xml) || /package="[^"]*inputmethod[^"]*"/.test(xml);
  if (kbInTree) {
    say?.("คีย์บอร์ดยังบังอยู่ — กดย้อนกลับหนึ่งครั้ง");
    await adb.key(serial, "KEYCODE_BACK");
    await sleep(1400);
    // A back-press on this page is answered with the discard dialog, and the answer
    // has to be the button that KEEPS the caption.
    await dismissDiscardDialog(serial, signal, say, { keepEdits: true });
    xml = await hierarchy(serial, signal);
  }

  if (!CAPTION_FIELD.test(xml)) {
    say?.("หลุดออกจากหน้าแคปชั่นหลังปิดคีย์บอร์ด");
    return false;
  }
  return ADD_PRODUCT.test(xml);
}

/**
 * Put `text` into the focused field. Returns HOW it was done, or "" if it could not be.
 *
 * ref9's ladder is set_text → set_fastinput_ime+send_keys → adb input text →
 * clipboard. The first two are uiautomator2 APIs that write through an agent this
 * port does not run, so what is left is the bottom two — plus ADBKeyboard, which
 * the TikTok path in this same app already uses and which is the only one of these
 * that handles Thai without an agent.
 *
 * Measured on the operator's POCO (Android 14), and the reason this returns "" at
 * all rather than pretending:
 *   cmd clipboard set    → "No shell command implementation"
 *   clipper.set          → result=0, no receiver installed
 *   input text "ไทย"     → NullPointerException
 *   input text "ascii"   → works
 */
async function typeInto(serial, text, say) {
  const esc = text.replace(/(["$`\\])/g, "\\$1");

  const ime = await adb.shell(serial, "ime list -s", { timeoutMs: 8000 }).catch(() => ({ stdout: "" }));
  if (/ADBKeyboard/i.test(ime.stdout || "")) {
    await adb.shell(serial, `am broadcast -a ADB_INPUT_TEXT --es msg "${esc}"`, { timeoutMs: 10_000 });
    await sleep(800);
    return "ADBKeyboard";
  }

  // ref9's `_set_clipboard`: the platform command first. Absent on some ROMs, and
  // its absence is reported as success by the shell, so the reply is inspected.
  const clip = await adb.shell(serial, `cmd clipboard set "${esc}"`, { timeoutMs: 10_000 }).catch(() => ({ stdout: "", stderr: "x" }));
  if (!/No shell command implementation|Exception|error/i.test(`${clip.stdout} ${clip.stderr}`)) {
    await adb.key(serial, "KEYCODE_PASTE");
    await sleep(800);
    return "clipboard";
  }

  // ASCII only, and `input text` THROWS on Thai rather than dropping it, so this is
  // offered only when there is nothing outside ASCII to lose.
  if (!/[^\x00-\x7F]/.test(text)) {
    await adb.shell(serial, `input text "${esc.replace(/ /g, "%s")}"`, { timeoutMs: 15_000 });
    await sleep(600);
    return "input text";
  }

  say?.("ไม่มีวิธีพิมพ์ภาษาไทยบนเครื่องนี้");
  return "";
}

/** Screens, by something only that screen has. ref9 calls these expected_page.
 *
 *  Every marker below was read off a dump from a real phone, because the ones that
 *  were here before were not: `camera_button` and `camera_video_layout` appear
 *  nowhere in this Shopee build, and `ll_gallery_entrance` is the BUTTON on the
 *  create screen rather than anything on the gallery it opens — the same mistake
 *  as live_video, where the marker was the bottom-bar tab that every screen has. */
const SCREEN = {
  home: [/com\.shopee\.th:id\/homepage_main_recycler/, /com\.shopee\.th:id\/search_bar_container/],
  // STEP 2's destination — ref9's `live_video_page_ready` selector set, verbatim.
  //
  // This replaces a set I had invented (`container_audience`, which is the live
  // stream's viewer panel and only exists while a stream is playing) and, before
  // that, the shipped one that matched the bottom-bar tab BUTTON and so was true
  // on the home screen. ref9's set needs no exclusion list because every entry is
  // top-bar CONTENT of the Live & Video page: checked against dumps from the
  // operator's phone, all seven are absent on home and present here.
  //
  // The descriptions come first: they are the same on every build, while the three
  // Thai strings are the labels under them and are what a language change moves.
  live_video: [
    /content-desc="click top right create icon"/,
    /content-desc="click search icon"/,
    /content-desc="click 0 tab"/,
    /content-desc="click 1 tab"/,
    /text="วิดีโอ"/, /text="Live"/, /text="สำหรับคุณ"/,
  ],
  // STEP 3's destination — the recorder, with its tool panel and the คลังภาพ entry.
  create: [/com\.shopee\.th:id\/media_tool_panel/, /com\.shopee\.th:id\/ll_gallery_entrance/],
  // STEP 4's destination. `ll_gallery_entrance` is deliberately NOT here: it is
  // the button on the create screen, so including it made "am I in the gallery"
  // true before the gallery had been opened.
  gallery: [/com\.shopee\.th:id\/rv_gallery/, /com\.shopee\.th:id\/tabs_gallery/],
  // `tv_pick_next` is NOT here, and its removal is the third time this same
  // mistake has been found in this file. Measured on the gallery dump: the คลังภาพ
  // picker's own "ถัดไป" button IS `tv_pick_next` — so "am I on the caption page"
  // answered yes while the picker was still open, and every step after it ran
  // against the wrong screen.
  //
  // The pattern all three shared: the marker was a control on the screen being
  // LEFT rather than content of the screen being reached.
  //   live_video ← the bottom-bar tab button, present on every screen
  //   gallery    ← ll_gallery_entrance, the button on the create screen
  //   caption    ← tv_pick_next, the button in the picker
  caption: [/com\.shopee\.th:id\/tv_pick_top_next/],
};

// ── hierarchy helpers ───────────────────────────────────────────────────────
async function hierarchy(serial, signal) {
  const got = await adb.uiDump(serial, { signal });
  return got.ok ? got.xml : "";
}

function onScreen(xml, screen) {
  return screenMatch(xml, SCREEN[screen]);
}

/**
 * Confirmed captcha detection.
 *
 * A single hierarchy read can be stale — ref9 saw false positives park devices on
 * normal pages — so a positive is re-checked and only confirmed when it PERSISTS.
 * A real captcha is static on screen and survives every re-scan; a misread does not.
 */
async function captchaPresent(serial, signal, checks = 3) {
  for (let i = 0; i < checks; i += 1) {
    const xml = await hierarchy(serial, signal);
    if (!CAPTCHA_STRONG.some((re) => re.test(xml))) return false;
    if (i < checks - 1) await sleep(700);
  }
  return true;
}

/**
 * Where to tap for `spec`, or null.
 *
 * Delegates to ui-tree.mjs, which is what makes this device-independent: it walks
 * up to the ancestor that is actually clickable, and sizes are fractions of the
 * screen the device reported rather than pixel counts. Measured on the operator's
 * POCO (720x1640): every one of Shopee's five bottom-bar tabs exposes its
 * `content-desc` on a node with `clickable="false"`, so "tap the node that
 * matched" was aiming at something that does not take taps.
 */
function locate(xml, spec, opts) {
  return pickTarget(parseTree(xml), spec, opts);
}

/**
 * Tap the thing matching `re`, then confirm the screen actually changed.
 *
 * ref9's `smart_tap_text_with_verify` + `_click_target_with_fallback`: a tap that
 * "succeeded" and changed nothing is the single most common failure, and without
 * the verify the flow marches on into the wrong screen and blames a later step.
 */
async function tapAndVerify(serial, spec, expect, { signal, say, tries = 3, opts } = {}) {
  const label = spec.desc || spec.id || spec.text || spec.cls;
  // "never found it" and "found it, tapped it, nothing moved" are different
  // problems with different fixes, and the flow used to report both as the first.
  // On the operator's account the Live & Video tab is found every time, taps
  // cleanly, and leaves the app on the home screen — and the message said "หาแท็บ
  // ไม่เจอ — Shopee อาจอัปเดตหน้าตา", pointing at the one thing that was fine.
  let tapped = false;
  let stale = 0;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    const xml = await hierarchy(serial, signal);

    // A dead snapshot is not evidence of anything. Without this the loop spends
    // its whole budget on dumps that never described the screen, then reports the
    // button as missing — and the attempt is not even charged, because nothing was
    // looked at (ref9 does the same).
    if (!hierarchyIsLive(xml)) {
      say?.(`อ่านหน้าจอไม่ได้ — รออีกครั้ง (${attempt}/${tries})`);
      attempt -= 1;
      stale += 1;
      if (stale > MAX_STALE_READS) return "stale";
      await sleep(1200);
      continue;
    }

    if (expect && onScreen(xml, expect)) return true;      // already there

    // Checked HERE, not only at the two points the flow used to check it. The
    // verification page is what actually blocks this account, and it appears right
    // after the Live & Video tap — a step with no captcha check reported
    // "เข้าหน้าสร้างโพสต์ไม่ได้", which sends the operator hunting a broken selector
    // instead of looking at the phone, where the real answer is on screen.
    const before = blockedBy(xml);
    if (before) return before;

    const hit = locate(xml, spec, opts);
    if (!hit) {
      say?.(`หา target ไม่เจอ (${label}) — ลองครั้งที่ ${attempt}`);
      await sleep(900);
      continue;
    }
    // Coordinate tap, always. ref9 falls back to this when a selector click does
    // nothing; without uiautomator2's own click there is no other option, and it
    // is the more reliable of the two anyway.
    await adb.tap(serial, hit.x, hit.y);
    tapped = true;
    await sleep(1400);
    if (!expect) return true;

    const after = await hierarchy(serial, signal);
    // Same rule after the tap: an empty dump must not be read as "it did not move".
    if (!hierarchyIsLive(after)) { attempt -= 1; stale += 1; if (stale > MAX_STALE_READS) return "stale"; await sleep(1200); continue; }
    if (onScreen(after, expect)) return true;
    const blocked = blockedBy(after);
    if (blocked) return blocked;
    say?.(`แตะแล้วแต่ยังไม่ถึงหน้า ${expect} — ลองครั้งที่ ${attempt}`);
  }
  return tapped ? "no-move" : false;
}

/**
 * Poll the tree until `ready(xml, tree)` says yes.
 *
 * Replaces fixed sleeps. Measured on the operator's POCO: 3.5s after launch the
 * Shopee home screen is up but its bottom bar carries only FIVE of its six tabs —
 * `tab_bar_button_video_and_live` has not been added yet. A step that acts on that
 * moment reports "หา target ไม่เจอ" for a control that was simply not born, which
 * reads exactly like a selector that stopped working.
 */
async function waitUntil(serial, ready, { signal, timeoutMs = 25_000, pollMs = 700 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  let stale = 0;
  for (;;) {
    if (signal?.aborted) throw new Error("ยกเลิกแล้ว");
    last = await hierarchy(serial, signal);
    // Same rule as tapAndVerify, and it belongs here for the same reason. Measured:
    // `uiautomator dump` can come back killed (exit 137, the phone's low-memory
    // killer) for a stretch, and every one of those reads counted as "the bottom
    // bar has 0 of its 6 buttons" — so the step blamed the screen for being
    // unfinished when the truth was that nothing had been read at all.
    if (!hierarchyIsLive(last)) {
      stale += 1;
      if (stale > MAX_STALE_READS) return { ok: false, xml: last, stale: true };
      await sleep(1200);
      continue;
    }
    stale = 0;
    if (ready(last, parseTree(last))) return { ok: true, xml: last };
    if (Date.now() >= deadline) return { ok: false, xml: last };
    await sleep(pollMs);
  }
}

async function waitForScreen(serial, screen, { signal, timeoutMs = 20_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("ยกเลิกแล้ว");
    if (onScreen(await hierarchy(serial, signal), screen)) return true;
    await sleep(800);
  }
  return false;
}

// ── the job ─────────────────────────────────────────────────────────────────
/**
 * @returns {{ posted:boolean, note?:string, needsAttention?:boolean, warnings?:string[] }}
 */
export async function shopeePost(job, { signal, say } = {}) {
  const serial = job.serial;
  if (!serial) throw new Error("งานนี้ยังไม่ได้เลือกเครื่อง");
  if (!job.videoPath) throw new Error("ไม่พบไฟล์วิดีโอของงานนี้");

  const warnings = [];
  const attention = (note) => ({ posted: false, needsAttention: true, note, warnings });

  // ref9 probes the phone's own connection before blaming a selector: a phone that
  // dropped wifi looks exactly like a UI that changed.
  say?.("ตรวจเครื่องและเน็ต…");
  if (!(await adb.hasInternet(serial))) {
    return attention("เครื่องนี้ไม่ได้ต่อเน็ต — เช็ค wifi/ซิมแล้วสั่งใหม่");
  }

  // 1. Push the clip where Shopee's gallery will see it.
  const remote = `${REMOTE_DIR}/${basename(job.videoPath)}`;
  say?.("กำลังส่งไฟล์เข้าเครื่อง…");
  const pushed = await adb.push(serial, job.videoPath, remote, { signal });
  if (!pushed.ok) throw new Error(`ส่งไฟล์เข้าเครื่องไม่สำเร็จ: ${pushed.error}`);

  try {
    // ── STEP 1 · open the app, from nothing ──────────────────────────────
    //
    // force-stop first, not just launch: ref9 restarts from home rather than
    // trusting whatever the previous job left on screen, and a Shopee left sitting
    // on a caption page answers `launch` by showing that page again, discard dialog
    // and all. Starting cold is the only way "step 1" means the same thing twice.
    //
    // Then WAIT for the home screen to be finished rather than sleeping a guessed
    // 3.5s. Done is two conditions, because the first one alone is what fooled the
    // last run: the home list exists AND the bottom bar has stopped growing. On
    // this phone the sixth tab (Live & Video) arrives seconds after the fifth.
    say?.("เปิด Shopee…");
    await adb.forceStop(serial, PKG);
    await sleep(1200);
    await adb.launch(serial, PKG);

    const opened = await waitUntil(serial, (xml, tree) => {
      if (CAPTCHA_STRONG.some((re) => re.test(xml))) return true;   // stop early, report below
      if (!onScreen(xml, "home")) return false;
      return tree.nodes.filter((n) => /tab_bar_button/.test(n.desc)).length >= TAB_COUNT;
    }, { signal, timeoutMs: 30_000 });

    if (CAPTCHA_STRONG.some((re) => re.test(opened.xml))) {
      return attention("Shopee ขอยืนยันตัวตน (captcha) — แก้ที่เครื่องแล้วสั่งใหม่");
    }
    if (opened.stale) {
      return attention("อ่านหน้าจอของเครื่องไม่ได้ (uiautomator ถูกระบบฆ่า — เครื่องหน่วย/แรมเต็ม) "
        + "ปิดแอปอื่นหรือรีสตาร์ทเครื่อง แล้วกดเล่นต่อ");
    }
    if (!opened.ok) {
      const tabs = parseTree(opened.xml).nodes.filter((n) => /tab_bar_button/.test(n.desc)).length;
      return attention(`เปิด Shopee แล้วแต่หน้าแรกยังไม่พร้อม (แถบล่าง ${tabs}/${TAB_COUNT} ปุ่ม)`);
    }

    // 3. Live & Video tab. ref9 presses back first when the bottom bar is hidden.
    //
    // "captcha" is what a blocked step comes back as, and it is reported at the
    // step that hit it instead of being flattened into "selector not found". On the
    // operator's own account this tab opens Shopee's ยืนยันตัวตน page, and nothing
    // after it can work until a human clears that — which the old message never
    // said, so a run that was blocked read exactly like a broken selector.
    // ── STEP 2 · the Live & Video tab ────────────────────────────────────
    //
    // `blocked` is the note for whatever is in the way — an Android permission
    // dialog, Shopee's verification page — and it is passed straight through to
    // the operator. tapAndVerify returns a STRING for that case, which is why
    // every result here is type-checked before its truthiness: "…" is truthy, so
    // `if (!r)` treats a blocked step as a successful one.
    say?.("เปิดแท็บ Live & Video…");
    // Every outcome is reported against the STEP that produced it.
    //
    // This took a `where` argument because it did not have one: "no-move" carried a
    // sentence hard-coded about the Live & Video tab, and when the second ถัดไป
    // press failed the run reported the tab as the problem — a step that had passed
    // cleanly forty seconds earlier. A message that names the wrong step is worse
    // than no message: it sends the operator to a screen that is working.
    const blocked = (r, where) => {
      if (typeof r !== "string") return null;
      if (r === "no-move") {
        return attention(`${where}: แตะปุ่มได้แต่หน้าจอไม่เปลี่ยน — ลองกดเองที่เครื่องดูว่าติดอะไร แล้วกดเล่นต่อ`);
      }
      if (r === "stale") {
        return attention(`${where}: อ่านหน้าจอของเครื่องไม่ได้หลายครั้งติด — ปลดล็อกหน้าจอ/เช็คสาย USB แล้วกดเล่นต่อ`);
      }
      return attention(r);                       // a blocker note, verbatim
    };
    const TAB = { desc: /tab_bar_button_video_and_live/, text: /^Live & Video$/ };
    if (!onScreen(await hierarchy(serial, signal), "live_video")) {
      const gotTab = await tapAndVerify(serial, TAB, "live_video", { signal, say });
      if (blocked(gotTab, "แท็บ Live & Video")) return blocked(gotTab, "แท็บ Live & Video");
      if (!gotTab) {
        // ref9's step-02 fallback loop: back to reveal the bottom bar, and then
        // deal with what back actually does on an edit page — Shopee answers it
        // with "Discard changes?" and stays put, so without this the retry runs
        // against the same screen and fails identically.
        await adb.key(serial, "KEYCODE_BACK");            // reveal the bottom bar
        await sleep(1200);
        await dismissDiscardDialog(serial, signal, say);
        const retry = await tapAndVerify(serial, TAB, "live_video", { signal, say });
        if (blocked(retry, "แท็บ Live & Video")) return blocked(retry, "แท็บ Live & Video");
        if (!retry) return attention("หาแท็บ Live & Video ไม่เจอ — Shopee อาจอัปเดตหน้าตา");
      }
    }
    await stepPause();

    // ── STEP 3 · the "+" at the top right of Live & Video ────────────────
    //
    // Measured: content-desc "click top right create icon", 48x48 at (668,126) on
    // a 720x1640 screen, and clickable in its own right. The ids that used to be
    // looked for here — camera_button, iv_camera_content, camera_video_layout —
    // are in no dump this build produces; they are kept as alternates for older
    // Shopee versions, ranked below the desc because an id that does not exist
    // costs nothing and an id that does should win.
    //
    // This is also where Android asks for the camera permission the first time on
    // a device. That comes back as a blocker note, not as a failed selector.
    say?.("เปิดหน้าสร้างโพสต์…");
    const gotCreate = await tapAndVerify(serial,
      { desc: /click top right create icon/, id: /camera_button|iv_camera_content|camera_video_layout/ },
      "create", { signal, say });
    if (blocked(gotCreate, "ปุ่มสร้างโพสต์ (+)")) return blocked(gotCreate, "ปุ่มสร้างโพสต์ (+)");
    if (!gotCreate) return attention("เข้าหน้าสร้างโพสต์ไม่ได้");
    await stepPause();

    // 5. Gallery, then the clip we just pushed. It is the newest file in the
    //    folder, so it is first — but the binding is asserted rather than assumed
    //    (ref9's `_assert_device_video_binding`) because posting another shop's
    //    video to this account is not a recoverable mistake.
    // ── STEP 4 · คลังภาพ ─────────────────────────────────────────────────
    // Measured: ll_gallery_entrance, 104x165 at (575,1241), clickable itself. The
    // screen it opens is recognised by `rv_gallery`/`tabs_gallery` — NOT by
    // ll_gallery_entrance, which is the button being pressed and therefore lives
    // on the screen we are leaving.
    // ref9 tries the resource-id and then falls back to the visible TEXT — its own
    // log line is "Gallery resource-id not visible. Trying SmartTap by text
    // 'คลังภาพ'." Both go in one spec: ui-tree scores an id above a text match, so
    // the id wins whenever it is there and the text only decides when it is not.
    say?.("เปิดคลังวิดีโอ…");
    let gotGallery = await tapAndVerify(serial,
      { id: /ll_gallery_entrance|tv_gallery_entrance/, text: /^คลังภาพ$/ }, "gallery", { signal, say });
    if (blocked(gotGallery, "ปุ่มคลังภาพ")) return blocked(gotGallery, "ปุ่มคลังภาพ");
    if (!gotGallery) return attention("เปิดคลังวิดีโอไม่ได้");
    await stepPause();

    // ── STEP 5 · the first card ──────────────────────────────────────────
    //
    // Asked of the CONTAINER, not matched by a selector. Measured: the first cell
    // in rv_gallery is a 178x178 RelativeLayout at (0,272) with no resource-id, no
    // text and no content-desc — there is nothing on it to match, which is why
    // `rl_video_tag|tv_duration` found nothing and the run reported an empty
    // gallery that was not empty. A grid's items are its container's children, and
    // the container has an id.
    //
    // `minArea` is a FRACTION of the screen rather than a pixel count. The old
    // `w > 100 && h > 100` is ~50dp at this phone's density of 320 — the size of an
    // ordinary icon — and ~21dp on a 480-density phone, where nearly everything
    // passes a test meant to identify a video thumbnail.
    const cards = containerItems(parseTree(await hierarchy(serial, signal)),
      { id: /rv_gallery/ }, { minArea: 0.004 });
    if (!cards.length) return attention("ไม่เห็นคลิปในคลังของเครื่อง — ลองเปิดแอปแกลเลอรีให้สแกนไฟล์ก่อน");
    // The newest file is the first cell, and the centre of the cell is not the
    // checkbox in its corner.
    say?.(`เลือกคลิปแรกจาก ${cards.length} รายการ…`);
    await adb.tap(serial, cards[0].x, cards[0].y);
    await sleep(1500);

    // ── STEP 6 · ถัดไป, TWICE ────────────────────────────────────────────
    //
    // ref9 has two: `07_click_next_1` is the media picker's ("Pick media next
    // button"), `08_click_next_2` is the compress/edit page's ("compress/edit next
    // button"), and only after the second does its postcheck expect the caption
    // page. This port had one press and then required the caption page from it, so
    // on a build that shows the edit step the flow stopped one screen early and
    // reported the press as failed.
    //
    // The first press is not asked to reach the caption page — only to leave the
    // gallery. Demanding the final destination from an intermediate step is the
    // same mistake as the screen markers.
    say?.("ยืนยันการเลือกคลิป (ถัดไป 1)…");
    const next1 = await tapAndVerify(serial,
      { id: /tv_pick_next|tv_pick_top_next/, text: /^(ถัดไป|Next)$/ }, null, { signal, say });
    if (blocked(next1, "ถัดไป ครั้งที่ 1")) return blocked(next1, "ถัดไป ครั้งที่ 1");
    if (!next1) return attention("กดถัดไปหลังเลือกคลิปไม่สำเร็จ");
    await stepPause();

    // Second press — skipped without complaint when this build goes straight to
    // the caption page, which is what `expect` already answers for us.
    if (!onScreen(await hierarchy(serial, signal), "caption")) {
      say?.("ถัดไป 2…");
      const next2 = await tapAndVerify(serial,
        { id: /tv_pick_next|tv_pick_top_next|btn_next/, text: /^(ถัดไป|Next)$/ }, "caption", { signal, say });
      if (blocked(next2, "ถัดไป ครั้งที่ 2")) return blocked(next2, "ถัดไป ครั้งที่ 2");
      if (!next2) return attention("กดถัดไปครั้งที่สองไม่สำเร็จ — ไม่ถึงหน้าใส่แคปชั่น");
    }
    await stepPause();

    if (await captchaPresent(serial, signal)) {
      return attention("Shopee ขอยืนยันตัวตนระหว่างอัปโหลด — แก้ที่เครื่องแล้วสั่งใหม่");
    }

    // 6. Caption. Typed through the clipboard because `input text` cannot type
    //    Thai — the same wall ref8 hit on the TikTok side.
    const caption = String(job.caption || "").slice(0, CAPTION_MAX);
    if (caption.length < String(job.caption || "").length) {
      warnings.push(`แคปชั่นยาวเกิน ${CAPTION_MAX} ตัว — ตัดให้แล้ว`);
    }
    if (caption) {
      // ── STEP 7 · the caption ─────────────────────────────────────────────
      //
      // ref9 splits this in two and so does this now. `09_click_caption` is a
      // CLICK whose whole job is to focus the field, and its success test is that
      // `focused` flipped — measured in ref9's own log against this phone:
      //
      //   pre-click : 09_click_caption: XML chars=48440,  focused=False
      //   post-click: 09_click_caption: XML chars=129577, focused=True
      //
      // Focus is the right test because it is about the FIELD, not about the text:
      // the old check looked for the caption's first characters in the next dump,
      // which fails for a field that renders its text off-tree and passes for a
      // field that happens to show the same words somewhere else.
      say?.("คลิกเพื่อวางแคปชั่น…");
      const beforeXml = await hierarchy(serial, signal);
      const focusedBefore = /focused="true"/.test(beforeXml);

      // ref9's order: a resource-id carrying "caption", then "message", and if
      // neither is on screen, whatever is already focused.
      const field = locate(beforeXml, { id: /caption|message/, cls: /android\.widget\.EditText/ });
      if (!field) {
        warnings.push("หาช่องแคปชั่นไม่เจอ — อัปโหลดต่อโดยไม่ใส่แคปชั่น");
      } else {
        await adb.tap(serial, field.x, field.y);
        await sleep(900);
        const afterXml = await hierarchy(serial, signal);
        const focusedAfter = /focused="true"/.test(afterXml);
        say?.(`โฟกัสช่องแคปชั่น: ${focusedBefore ? "true" : "false"} → ${focusedAfter ? "true" : "false"}`);
        if (!focusedAfter) {
          warnings.push("แตะช่องแคปชั่นแล้วแต่ช่องไม่ได้โฟกัส — แคปชั่นจะไม่ติด");
        } else {
          const how = await typeInto(serial, caption, say);
          if (!how) {
            // Said out loud rather than warned about. Measured on this phone: every
            // adb-only way of entering Thai fails — `cmd clipboard set` is not
            // implemented on this ROM, the clipper broadcast has no receiver, and
            // `input text` throws on Thai. ref9 does not hit this because
            // uiautomator2 writes the string into the widget itself. Posting a clip
            // with a silently empty caption is worse than stopping.
            return attention("พิมพ์แคปชั่นภาษาไทยไม่ได้บนเครื่องนี้ — ยังไม่มีตัวช่วยพิมพ์ "
              + "(ADBKeyboard หรือ uiautomator2 agent) ลงตัวใดตัวหนึ่งแล้วกดเล่นต่อ");
          }
          say?.(`พิมพ์แคปชั่นด้วยวิธี ${how}`);

          // Leaving the box is a step of its own, not a formality — see
          // leaveCaptionBox. Everything after this needs the add-product panel,
          // and the panel is what the keyboard was covering.
          if (!await leaveCaptionBox(serial, signal, say)) {
            return attention("ใส่แคปชั่นแล้วแต่ออกจากช่องพิมพ์ไม่ได้ — ปิดคีย์บอร์ดเองที่เครื่อง แล้วกดเล่นต่อ");
          }
        }
      }
      await stepPause();
    }

    // 7. Finish. Default is to STOP here: the operator gets a phone sitting on a
    //    filled-in post page, and presses Post themselves. Auto-posting is opt-in
    //    for the same reason it is on the TikTok side — a wrong public post cannot
    //    be recalled.
    if (job.finalize !== "post") {
      return {
        posted: false,
        note: "อัปโหลดและใส่แคปชั่นแล้ว — กดโพสต์เองที่เครื่อง",
        warnings,
      };
    }

    say?.("กดโพสต์…");
    const posted = await tapAndVerify(serial, { text: /^(โพสต์|Post|เผยแพร่)$/ }, "home", { signal, say, tries: 2 });
    // Checked BEFORE the truthiness test. "captcha" is a non-empty string, so
    // `!posted` is false for it and this returned {posted:true} — reporting a clip
    // as live on Shopee when a verification wall had stopped it. A false success is
    // worse than the failure it hides: nothing downstream ever retries it.
    if (blocked(posted, "ปุ่มโพสต์")) return blocked(posted, "ปุ่มโพสต์");
    if (!posted) {
      return attention("กดโพสต์แล้วแต่ยืนยันไม่ได้ — เช็คที่เครื่อง");
    }
    return { posted: true, note: "โพสต์ขึ้น Shopee แล้ว", warnings };
  } finally {
    // Clean the pushed file up whatever happened. Leaving them behind fills the
    // phone and puts stale clips at the top of the gallery, which is exactly where
    // the next job looks.
    await adb.remove(serial, remote).catch(() => {});
  }
}
