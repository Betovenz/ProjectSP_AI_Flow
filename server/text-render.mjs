// Thai text -> transparent PNG, rendered by Chromium.
//
// ffmpeg's `drawtext` cannot set Thai. It has no HarfBuzz shaping, so it lays
// glyphs out left to right at fixed advances — which puts vowels and tone marks
// beside their consonant instead of above and below it, and breaks the
// combining pairs entirely. "สวัสดี" comes out as mojibake that still looks like
// text at a glance, which is worse than failing.
//
// Chromium already shapes Thai correctly, and Electron ships one. So every text
// card in the fx set (intro, outro, caption, kinetic, templates) is an HTML page
// screenshotted to a transparent PNG, then composited by ffmpeg's `overlay` —
// which only has to move pixels around and cannot mangle a script it never
// parses.
//
// The renderer lives in the Electron main process (electron/main.js registers
// it at boot). In `npm run bridge` mode there is no Chromium, and this module
// says so plainly rather than silently dropping every text overlay — a video
// that renders fine but has no captions is a bug you find after the batch.

import { writeFileSync } from "node:fs";

let renderer = null;

/**
 * Called once by the Electron main process. `fn(html, {width, height})` must
 * resolve to a PNG Buffer with transparency preserved.
 */
export function registerRenderer(fn) {
  renderer = fn;
}

export function canRenderText() {
  return Boolean(renderer);
}

/**
 * Why text is unavailable — and what to actually type.
 *
 * "open it through Electron" is not an instruction anyone can follow: the app
 * ships two launchers and neither is named Electron. Name the command.
 */
export const NO_RENDERER_REASON =
  "โหมดนี้ไม่มี Chromium สำหรับเรนเดอร์ข้อความไทย — เอฟเฟกต์ที่มีข้อความ "
  + "(การ์ดเปิด/ปิด, แคปชั่น, kinetic) จะถูกข้าม "
  + 'ปิดหน้าต่างนี้แล้วเปิดใหม่ด้วย  watchdog.bat app  (หรือดับเบิลคลิก electron.bat)';

// ── the band ───────────────────────────────────────────────────────────────
// Cards render as a BAND — full frame width, a few hundred pixels tall — not as
// a full 1080x1920 canvas.
//
// Not a style choice. capturePage() returns the window's own surface, and
// Windows clamps a window to the display: on a 1366x728 work area a 1920-tall
// card came back as 1080x728 with scrollbars painted into the video. The obvious
// escapes do not work either — enableLargerThanScreen makes the data: URL fail
// to load outright, and enableDeviceEmulation moves the viewport without moving
// the capture. A band always fits, and ffmpeg's overlay takes an x:y anyway, so
// the vertical placement that used to be CSS padding lives in bandY() instead.
export const BAND_H = 560;

/** Where a template's band sits in a frameH-tall frame. */
export function bandY(template, frameH, bandH = BAND_H) {
  switch (template) {
    case "topShadow": return Math.round(frameH * 0.10);
    case "centerQuote": return Math.round((frameH - bandH) / 2);
    case "card": return frameH - bandH - Math.round(frameH * 0.16);
    case "pill": return frameH - bandH - Math.round(frameH * 0.19);
    case "minimal": return frameH - bandH - Math.round(frameH * 0.18);
    case "bottomBar":
    default: return frameH - bandH - Math.round(frameH * 0.17);
  }
}

// Six overlay layouts, straight from ref7's fx_templates list
// (CLIP_PRODUCTION.md §6: ข้อความบนสุด / แถบล่าง / คำคมกลางจอ / การ์ด /
// เม็ดยา / มินิมอล). Each is a full-frame transparent canvas so ffmpeg can
// overlay at 0:0 and never has to compute a position.
export const TEMPLATES = ["topShadow", "bottomBar", "centerQuote", "card", "pill", "minimal"];

const TEMPLATE_CSS = {
// Each rule positions its text WITHIN the band; where the band itself goes is
// bandY()'s job.
  topShadow: `
    .wrap { align-items: flex-start; }
    .box { background: linear-gradient(180deg, rgba(0,0,0,.72) 0%, rgba(0,0,0,0) 100%);
           width: 100%; padding: 54px 78px 120px; }
    .t { font-size: 74px; font-weight: 700; text-shadow: 0 4px 22px rgba(0,0,0,.55); }`,
  bottomBar: `
    .wrap { align-items: center; }
    .box { background: rgba(12,14,18,.82); width: 100%; padding: 44px 72px; }
    .t { font-size: 66px; font-weight: 600; }`,
  centerQuote: `
    .wrap { align-items: center; }
    /* Centre on the BOX so the subtitle follows the title — putting text-align
       on .t alone left the sub hanging off to the left. */
    .box { padding: 0 96px; text-align: center; }
    .t { font-size: 84px; font-weight: 700; line-height: 1.3;
         text-shadow: 0 6px 34px rgba(0,0,0,.7); }`,
  card: `
    .wrap { align-items: center; }
    .box { background: rgba(255,255,255,.95); color: #14181f; margin: 0 66px;
           border-radius: 28px; padding: 44px 48px; }
    .t { font-size: 60px; font-weight: 600; color: #14181f; text-shadow: none; }`,
  pill: `
    .wrap { align-items: center; }
    .box { margin: 0 auto; text-align: center; }
    .t { display: inline-block; background: rgba(22,104,227,.94); border-radius: 999px;
         padding: 26px 52px; font-size: 58px; font-weight: 700; }`,
  minimal: `
    .wrap { align-items: center; }
    .box { padding: 0 78px; }
    .t { font-size: 62px; font-weight: 500; text-shadow: 0 3px 16px rgba(0,0,0,.75); }`,
};

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

/**
 * One text card as a standalone HTML document.
 *
 * `lines` are rendered as separate blocks so `fx_kinetic` can ask for one word
 * at a time and get identical typography and position every call — anything that
 * re-flows between frames reads as jitter, not animation.
 */
function cardHtml({ lines, template, width, height, accent, sub }) {
  const css = TEMPLATE_CSS[template] || TEMPLATE_CSS.bottomBar;
  const body = (Array.isArray(lines) ? lines : [lines])
    .filter((l) => String(l ?? "").trim())
    .map((l) => `<div class="t">${escapeHtml(l)}</div>`).join("");
  return `<!doctype html><html lang="th"><head><meta charset="utf-8">
<style>
  @font-face { font-family: "NotoThai"; src: local("Noto Sans Thai"), local("Leelawadee UI"), local("Tahoma"); }
  html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px;
                background: transparent; overflow: hidden; }
  .wrap { width: 100%; height: 100%; display: flex; justify-content: center; box-sizing: border-box; }
  .box { box-sizing: border-box; }
  .t { font-family: "NotoThai", "Noto Sans Thai", "Leelawadee UI", Tahoma, sans-serif;
       color: #fff; line-height: 1.32; word-break: break-word; }
  .sub { font-family: "NotoThai", "Noto Sans Thai", "Leelawadee UI", Tahoma, sans-serif;
         color: ${accent || "#8fc0ff"}; font-size: 44px; font-weight: 600; margin-top: 20px; }
  /* Per-template rules LAST so they win over the shared defaults above. Leaving
     this out silently rendered all six layouts identically, at the browser's
     default 16px — which read as "the card is broken" rather than "the template
     was ignored". */
  ${css}
</style></head><body><div class="wrap"><div class="box">${body}
${sub ? `<div class="sub">${escapeHtml(sub)}</div>` : ""}</div></div></body></html>`;
}

/**
 * Render one card to `destPath`. Throws with NO_RENDERER_REASON outside Electron.
 * Returns the path so callers can use it directly as an ffmpeg input.
 */
export async function renderTextCard(destPath, opts = {}) {
  if (!renderer) throw new Error(NO_RENDERER_REASON);
  const width = Number(opts.width) || 1080;
  const frameH = Number(opts.height) || 1920;
  const template = opts.template || "bottomBar";
  const height = Math.min(BAND_H, frameH);

  const png = await renderer(cardHtml({
    lines: opts.lines ?? opts.text ?? "",
    template,
    sub: opts.sub || "",
    accent: opts.accent || "",
    width, height,
  }), { width, height });
  writeFileSync(destPath, png);
  // `y` is where ffmpeg should overlay it — the PNG is a band, not a full canvas.
  return { path: destPath, width, height, y: bandY(template, frameH, height) };
}
