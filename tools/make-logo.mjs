// The GenClip Studio program logo, drawn in code with nothing but node's zlib.
//
//   node tools/make-logo.mjs
//
// Writes assets/logo-{16,24,32,48,64,128,256}.png and assets/genclip.ico.
//
// Why generated rather than a checked-in file: the mark already exists in three
// places (the web favicon, the top-bar brand, the extension icons) as the same
// few shapes — a rounded tile, a screen and a play arrow. Drawing it from one
// description keeps those in step, and a build that needs an icon can produce it
// instead of failing on a missing binary nobody remembered to commit.
//
// The renderer supersamples 4x4 per pixel. At 16px an aliased diagonal on the play
// arrow is the difference between a logo and a smudge, and there is no drawing
// library here to do it for us.

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "..", "assets");
const SIZES = [16, 24, 32, 48, 64, 128, 256];

// Brand colours, the same ones web/styles.css uses.
const BG_TOP = [22, 104, 227];      // --accent
const BG_BOTTOM = [15, 87, 196];    // --accent-hover, for a gentle vertical wash
const FG = [255, 255, 255];

// ── geometry, described on a 0..1 square so every size renders identically ──
const TILE_INSET = 0.02;
const TILE_RADIUS = 0.22;

// The screen: a rounded rectangle on the left.
const SCREEN = { x: 0.15, y: 0.31, w: 0.37, h: 0.38, r: 0.07, t: 0.068 };
// The play arrow, to its right. The GAP matters more than the size: with the base
// tucked against the screen the two shapes read as one blob, and at 16px a blob is
// all anyone ever sees.
const ARROW = { tip: 0.85, base: 0.60, y: 0.50, half: 0.17 };

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

/** Signed-ish test: is (x, y) inside a rounded rect? */
function inRoundRect(x, y, rect) {
  const { x: rx, y: ry, w, h, r } = rect;
  if (x < rx || y < ry || x > rx + w || y > ry + h) return false;
  const cx = clamp(x, rx + r, rx + w - r);
  const cy = clamp(y, ry + r, ry + h - r);
  return Math.hypot(x - cx, y - cy) <= r;
}

/** The screen is an OUTLINE, so its inside is the ring between two rounded rects. */
function inScreenStroke(x, y) {
  if (!inRoundRect(x, y, SCREEN)) return false;
  const t = SCREEN.t;
  const inner = {
    x: SCREEN.x + t, y: SCREEN.y + t,
    w: SCREEN.w - t * 2, h: SCREEN.h - t * 2,
    r: Math.max(0.001, SCREEN.r - t),
  };
  return !inRoundRect(x, y, inner);
}

/** Right-pointing triangle, tapering from the base to a point at the tip. */
function inArrow(x, y) {
  const { tip, base, y: ay, half } = ARROW;
  if (x < base || x > tip) return false;
  const span = half * (1 - (x - base) / (tip - base));
  return Math.abs(y - ay) <= span;
}

/** Colour at one sample point in 0..1 space. Returns [r,g,b,a]. */
function sample(x, y) {
  const lo = TILE_INSET;
  const hi = 1 - TILE_INSET;
  const inner = hi - lo;
  const gx = x - lo;
  const gy = y - lo;
  const r = TILE_RADIUS;

  const cx = clamp(gx, r, inner - r);
  const cy = clamp(gy, r, inner - r);
  const outside = gx < 0 || gy < 0 || gx > inner || gy > inner
    || Math.hypot(gx - cx, gy - cy) > r;
  if (outside) return [0, 0, 0, 0];

  if (inScreenStroke(x, y) || inArrow(x, y)) return [...FG, 255];

  const t = gy / inner;
  return [
    Math.round(BG_TOP[0] + (BG_BOTTOM[0] - BG_TOP[0]) * t),
    Math.round(BG_TOP[1] + (BG_BOTTOM[1] - BG_TOP[1]) * t),
    Math.round(BG_TOP[2] + (BG_BOTTOM[2] - BG_TOP[2]) * t),
    255,
  ];
}

/** One pixel, averaged over a 4x4 grid of samples. */
function pixel(size, px, py) {
  const N = 4;
  let r = 0; let g = 0; let b = 0; let a = 0;
  for (let sy = 0; sy < N; sy += 1) {
    for (let sx = 0; sx < N; sx += 1) {
      const [pr, pg, pb, pa] = sample((px + (sx + 0.5) / N) / size, (py + (sy + 0.5) / N) / size);
      // Premultiplied accumulation, so a transparent sample cannot darken the edge.
      r += pr * pa; g += pg * pa; b += pb * pa; a += pa;
    }
  }
  if (a === 0) return [0, 0, 0, 0];
  return [Math.round(r / a), Math.round(g / a), Math.round(b / a), Math.round(a / (N * N))];
}

// ── PNG ─────────────────────────────────────────────────────────────────────
function crc32(buf) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * stride] = 0;                 // filter: none
    for (let x = 0; x < size; x += 1) {
      const [r, g, b, a] = pixel(size, x, y);
      const at = y * stride + 1 + x * 4;
      raw[at] = r; raw[at + 1] = g; raw[at + 2] = b; raw[at + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;                            // bit depth
  ihdr[9] = 6;                            // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ── ICO ─────────────────────────────────────────────────────────────────────
/**
 * A Windows icon whose entries are whole PNGs.
 *
 * ICO has carried PNG-compressed images since Vista, which is what makes this
 * possible without a BMP encoder and its bottom-up rows and AND mask. A 256px
 * entry MUST be PNG anyway — the BMP form cannot express it, since the width byte
 * is 0 for 256.
 */
function ico(entries) {
  const dir = Buffer.alloc(6);
  dir.writeUInt16LE(0, 0);                // reserved
  dir.writeUInt16LE(1, 2);                // type: icon
  dir.writeUInt16LE(entries.length, 4);

  let offset = 6 + entries.length * 16;
  const records = [];
  for (const { size, data } of entries) {
    const rec = Buffer.alloc(16);
    rec[0] = size >= 256 ? 0 : size;      // 0 means 256
    rec[1] = size >= 256 ? 0 : size;
    rec[2] = 0;                           // palette entries
    rec[3] = 0;                           // reserved
    rec.writeUInt16LE(1, 4);              // colour planes
    rec.writeUInt16LE(32, 6);             // bits per pixel
    rec.writeUInt32LE(data.length, 8);
    rec.writeUInt32LE(offset, 12);
    records.push(rec);
    offset += data.length;
  }
  return Buffer.concat([dir, ...records, ...entries.map((e) => e.data)]);
}

// ── write ───────────────────────────────────────────────────────────────────
mkdirSync(OUT, { recursive: true });

const made = [];
for (const size of SIZES) {
  const data = png(size);
  writeFileSync(join(OUT, `logo-${size}.png`), data);
  made.push({ size, data });
}

// Windows shows different entries in different places — 16 in the title bar, 32
// in the taskbar, 48 in Explorer, 256 in the large-icon view — so all of them ship.
writeFileSync(join(OUT, "genclip.ico"), ico(made));

// The extension's toolbar icon is the same mark from the same geometry. It used to
// be a separate placeholder drawing, which meant the browser button and the app
// window were two different logos for one product.
const EXT = join(HERE, "..", "extension", "icons");
mkdirSync(EXT, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  writeFileSync(join(EXT, `genclip-${size}.png`), made.find((m) => m.size === size).data);
}

console.log(`logo: ${SIZES.length} png + genclip.ico -> ${OUT}`);
console.log("extension icons: 16/32/48/128 -> extension/icons");
