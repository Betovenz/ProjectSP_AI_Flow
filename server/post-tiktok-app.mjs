// Post one video to the TikTok APP on a real phone, over ADB.
//
// PORTED FROM ref8/TikTok Manager Pro (`main.py`) — the step order, the retry
// budget and the three-way Thai text entry are its. See ref/Ref9/README.md and
// extension-tiktok/README.md for how this differs from the WEB path, which drives
// tiktok.com in Chrome instead and shares none of this code.
//
// The one thing worth knowing before reading: `adb shell input text` CANNOT type
// Thai. It silently drops the characters. ref8 works around it with three
// fallbacks in order, and every one of them is needed on some device.

import { basename } from "node:path";
import * as adb from "./adb.mjs";

const PKG = "com.ss.android.ugc.trill";        // ref8's TIKTOK_PACKAGE (TikTok TH)
const REMOTE_DIR = "/sdcard/Movies/GenClipUpload";

const MAX_STEP_ATTEMPTS = 3;                    // ref8's MAX_STEP_ATTEMPTS
const MAX_APP_RESTARTS = 3;                     // ref8's MAX_APP_RESTARTS

const STEP_MIN_MS = 900;
const STEP_MAX_MS = 2200;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stepPause = () => sleep(STEP_MIN_MS + Math.random() * (STEP_MAX_MS - STEP_MIN_MS));

/** Screens, keyed on something only that screen has. */
const SCREEN = {
  home: [/data-e2e|Home|หน้าแรก|For You|สำหรับคุณ/],
  gallery: [/Album|อัลบั้ม|Gallery|คลังภาพ|Recents/],
  editor: [/Next|ถัดไป|ต่อไป/],
  post: [/Post|โพสต์|เผยแพร่/],
};

async function hierarchy(serial, signal) {
  const got = await adb.uiDump(serial, { signal });
  return got.ok ? got.xml : "";
}

const onScreen = (xml, screen) => (SCREEN[screen] || []).some((re) => re.test(xml));

function findNodes(xml, re) {
  const out = [];
  for (const m of xml.matchAll(/<node\b[^>]*\/?>/g)) {
    const tag = m[0];
    if (!re.test(tag)) continue;
    const b = tag.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (!b) continue;
    const [x1, y1, x2, y2] = b.slice(1).map(Number);
    out.push({
      clickable: /clickable="true"/.test(tag),
      x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2),
      w: x2 - x1, h: y2 - y1,
    });
  }
  return out;
}

async function tapAndVerify(serial, re, expect, { signal, say, tries = MAX_STEP_ATTEMPTS } = {}) {
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    const xml = await hierarchy(serial, signal);
    if (expect && onScreen(xml, expect)) return true;
    const hit = findNodes(xml, re).sort((a, b) => (b.clickable ? 1 : 0) - (a.clickable ? 1 : 0))[0];
    if (!hit) { say?.(`หา target ไม่เจอ — ลองครั้งที่ ${attempt}`); await sleep(900); continue; }
    await adb.tap(serial, hit.x, hit.y);
    await sleep(1400);
    if (!expect) return true;
    if (onScreen(await hierarchy(serial, signal), expect)) return true;
    say?.(`แตะแล้วยังไม่ถึงหน้า ${expect} — ลองครั้งที่ ${attempt}`);
  }
  return false;
}

/**
 * Type Thai into the focused field.
 *
 * `input text` is tried LAST, not first: it works for ASCII and silently drops
 * Thai, so leading with it means the common case looks like it worked and the
 * caption comes out empty. ref8 orders these the same way.
 */
async function typeText(serial, text, { say } = {}) {
  const esc = text.replace(/(["$`\\])/g, "\\$1");

  // 1. ADBKeyboard's broadcast API — the only one that handles Thai reliably,
  //    when the operator has it installed.
  const kb = await adb.shell(serial, "ime list -s", { timeoutMs: 8000 });
  if (/ADBKeyboard/i.test(kb.stdout)) {
    await adb.shell(serial, `am broadcast -a ADB_INPUT_TEXT --es msg "${esc}"`, { timeoutMs: 10_000 });
    await sleep(700);
    return "adbkeyboard";
  }

  // 2. The system clipboard, pasted.
  await adb.shell(serial, `am broadcast -a clipper.set -e text "${esc}"`, { timeoutMs: 10_000 });
  await sleep(400);
  await adb.key(serial, "KEYCODE_PASTE");
  await sleep(700);
  return "clipboard";
}

/**
 * @returns {{ posted:boolean, note?:string, needsAttention?:boolean, warnings?:string[] }}
 */
export async function tiktokAppPost(job, { signal, say } = {}) {
  const serial = job.serial;
  if (!serial) throw new Error("งานนี้ยังไม่ได้เลือกเครื่อง");
  if (!job.videoPath) throw new Error("ไม่พบไฟล์วิดีโอของงานนี้");

  const warnings = [];
  const attention = (note) => ({ posted: false, needsAttention: true, note, warnings });

  say?.("ตรวจเครื่องและเน็ต…");
  if (!(await adb.hasInternet(serial))) {
    return attention("เครื่องนี้ไม่ได้ต่อเน็ต — เช็ค wifi/ซิมแล้วสั่งใหม่");
  }

  const remote = `${REMOTE_DIR}/${basename(job.videoPath)}`;
  say?.("กำลังส่งไฟล์เข้าเครื่อง…");
  const pushed = await adb.push(serial, job.videoPath, remote, { signal });
  if (!pushed.ok) throw new Error(`ส่งไฟล์เข้าเครื่องไม่สำเร็จ: ${pushed.error}`);

  try {
    let restarts = 0;
    for (;;) {
      if (signal?.aborted) throw new Error("ยกเลิกแล้ว");
      say?.("เปิด TikTok…");
      await adb.forceStop(serial, PKG);
      await sleep(1200);
      await adb.launch(serial, PKG);
      await sleep(4500);

      const fg = await adb.foregroundPackage(serial);
      if (fg !== PKG) {
        // ref8 restarts the app rather than pressing on: whatever is in front is
        // not TikTok, and every subsequent tap would land on the wrong app.
        restarts += 1;
        if (restarts >= MAX_APP_RESTARTS) {
          return attention(`เปิด TikTok ไม่ขึ้น (หน้าปัจจุบันคือ ${fg || "ไม่ทราบ"})`);
        }
        continue;
      }

      // The create (+) button. Centre-bottom on every TikTok build; found by
      // content-desc first, with the geometric fallback below because that string
      // is localised.
      say?.("เปิดหน้าสร้างโพสต์…");
      let opened = await tapAndVerify(serial, /content-desc="(Create|Upload|สร้าง|โพสต์)"/, "gallery", { signal, say, tries: 2 });
      if (!opened) {
        const size = await adb.screenSize(serial);
        if (size) {
          // ref8's coordinate fallback for the create shortcut: dead centre of the
          // bottom bar.
          await adb.tap(serial, size.width / 2, size.height * 0.965);
          await sleep(2500);
          opened = onScreen(await hierarchy(serial, signal), "gallery");
        }
      }
      if (!opened) {
        restarts += 1;
        if (restarts >= MAX_APP_RESTARTS) return attention("เข้าหน้าสร้างโพสต์ของ TikTok ไม่ได้");
        continue;
      }
      await stepPause();

      // Pick the clip we just pushed — newest, so first in the grid.
      say?.("เลือกคลิป…");
      const grid = findNodes(await hierarchy(serial, signal), /class="android\.widget\.ImageView"/)
        .filter((n) => n.w > 100 && n.h > 100);
      if (!grid.length) return attention("ไม่เห็นคลิปในคลังของเครื่อง");
      await adb.tap(serial, grid[0].x, grid[0].y);
      await sleep(1800);

      if (!(await tapAndVerify(serial, />Next<|>ถัดไป<|>ต่อไป</, "editor", { signal, say }))) {
        return attention("กดถัดไปหลังเลือกคลิปไม่สำเร็จ");
      }
      await stepPause();

      // TikTok's editor has a second Next before the post page.
      await tapAndVerify(serial, />Next<|>ถัดไป<|>ต่อไป</, "post", { signal, say, tries: 2 });
      await stepPause();

      // Caption.
      const caption = [job.caption, (job.hashtags || []).map((h) => (h.startsWith("#") ? h : `#${h}`)).join(" ")]
        .filter(Boolean).join(" ");
      if (caption) {
        say?.("ใส่แคปชั่น…");
        const fields = findNodes(await hierarchy(serial, signal), /class="android\.widget\.EditText"/);
        if (!fields.length) {
          warnings.push("หาช่องแคปชั่นไม่เจอ — โพสต์ต่อโดยไม่ใส่แคปชั่น");
        } else {
          await adb.tap(serial, fields[0].x, fields[0].y);
          await sleep(800);
          const how = await typeText(serial, caption, { say });
          const check = await hierarchy(serial, signal);
          if (!check.includes(caption.slice(0, Math.min(8, caption.length)))) {
            warnings.push(`แคปชั่นอาจไม่ติด (ใช้วิธี ${how}) — ติดตั้ง ADBKeyboard บนเครื่องจะแม่นกว่า`);
          }
          await adb.key(serial, "KEYCODE_BACK");     // close the soft keyboard
          await sleep(600);
        }
        await stepPause();
      }

      // Finish. Same policy as every other destination in this app: staging is the
      // default, posting is asked for by name.
      if (job.finalize !== "post") {
        return {
          posted: false,
          note: "อัปโหลดและใส่แคปชั่นแล้ว — กดโพสต์เองที่เครื่อง",
          warnings,
        };
      }

      say?.("กดโพสต์…");
      const done = await tapAndVerify(serial, />Post<|>โพสต์<|>เผยแพร่</, "home", { signal, say, tries: 2 });
      if (!done) return attention("กดโพสต์แล้วแต่ยืนยันไม่ได้ — เช็คที่เครื่อง");
      return { posted: true, note: "โพสต์ขึ้น TikTok แล้ว", warnings };
    }
  } finally {
    await adb.remove(serial, remote).catch(() => {});
  }
}
