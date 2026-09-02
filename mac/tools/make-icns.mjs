// The GenClip Studio icon, as macOS wants it.
//
//   node mac/tools/make-icns.mjs
//
// Writes mac/assets/GenClipStudio.icns (the bundle icon) and mac/assets/logo-512.png
// (the dock icon when running from source, where there is no bundle).
//
// Why this is a second copy of the drawing rather than an import of
// tools/make-logo.mjs: that script is a top-level program, not a module — it
// renders and writes assets/ and extension/icons/ the moment it is imported.
// Importing it from here would rewrite the Windows icon set as a side effect of
// building for mac, which is exactly the kind of cross-contamination the mac
// tree exists to avoid. The geometry below is the same description, and the two
// icons stay identical because the numbers are the same numbers; the parts that
// differ are the ones that have to — macOS wants 512 and 1024 renditions, which
// Windows has no use for, and ICNS instead of ICO.
//
// Everything here is node's zlib and nothing else, same as the Windows script.

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "..", "assets");

// Brand colours — web/styles.css's --accent and --accent-hover.
const BG_TOP = [22, 104, 227];
const BG_BOTTOM = [15, 87, 196];
const FG = [255, 255, 255];

// Geometry on a 0..1 square, so every size renders from one description.
const TILE_INSET = 0.02;
const TILE_RADIUS = 0.22;
const SCREEN = { x: 0.15, y: 0.31, w: 0.37, h: 0.38, r: 0.07, t: 0.068 };
const ARROW = { tip: 0.85, base: 0.60, y: 0.50, half: 0.17 };

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

function inRoundRect(x, y, rect) {
  const { x: rx, y: ry, w, h, r } = rect;
  if (x < rx || y < ry || x > rx + w || y > ry + h) return false;
  const cx = clamp(x, rx + r, rx + w - r);
  const cy = clamp(y, ry + r, ry + h - r);
  return Math.hypot(x - cx, y - cy) <= r;
}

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

function inArrow(x, y) {
  const { tip, base, y: ay, half } = ARROW;
  if (x < base || x > tip) return false;
  const span = half * (1 - (x - base) / (tip - base));
  return Math.abs(y - ay) <= span;
}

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

/** One pixel, averaged over an NxN grid. 4x4 is what keeps the play arrow's
 *  diagonal from turning into a staircase at 16px; by 512 the diagonal covers
 *  enough pixels that 2x2 is indistinguishable and four times faster, which
 *  matters when the 1024 rendition alone is a million pixels. */
function pixel(size, px, py) {
  const N = size >= 512 ? 2 : 4;
  let r = 0; let g = 0; let b = 0; let a = 0;
  for (let sy = 0; sy < N; sy += 1) {
    for (let sx = 0; sx < N; sx += 1) {
      const [pr, pg, pb, pa] = sample((px + (sx + 0.5) / N) / size, (py + (sy + 0.5) / N) / size);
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

export function png(size) {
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

// ── ICNS ────────────────────────────────────────────────────────────────────
/**
 * An .icns whose every entry is a whole PNG.
 *
 * The format is an 8-byte header then a flat list of chunks: 4-byte OSType,
 * 4-byte big-endian length that INCLUDES those 8 bytes, then the payload. Since
 * OS X 10.7 the payload of the modern icon types may be a PNG file as-is, which
 * is why this needs no ARGB packer and no 24-bit RLE encoder.
 *
 * Both families are emitted on purpose. icp4/icp5/ic07/ic08/ic09 are the plain
 * point sizes; ic11..ic14 are the @2x renditions macOS asks for on a Retina
 * display. A bundle that ships only the first set renders a blurry dock icon on
 * every Mac sold in the last decade.
 */
function icns(entries) {
  const chunks = entries.map(({ type, data }) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 4, "ascii");
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  });
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(8);
  head.write("icns", 0, 4, "ascii");
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

// type -> pixel size. The same PNG serves two types where the pixel dimensions
// match (a 32px image is both icp5 at 1x and ic11 at 2x), so it is rendered
// once and referenced twice.
const LAYOUT = [
  ["icp4", 16],    // 16pt
  ["icp5", 32],    // 32pt
  ["ic11", 32],    // 16pt @2x
  ["ic12", 64],    // 32pt @2x
  ["ic07", 128],   // 128pt
  ["ic13", 256],   // 128pt @2x
  ["ic08", 256],   // 256pt
  ["ic14", 512],   // 256pt @2x
  ["ic09", 512],   // 512pt
  ["ic10", 1024],  // 512pt @2x
];

const cache = new Map();
const render = (size) => {
  if (!cache.has(size)) cache.set(size, png(size));
  return cache.get(size);
};

mkdirSync(OUT, { recursive: true });

const entries = LAYOUT.map(([type, size]) => ({ type, data: render(size) }));
const file = icns(entries);
writeFileSync(join(OUT, "GenClipStudio.icns"), file);

// Not part of the .icns: the dock icon for unpackaged runs, where there is no
// bundle to read one from (see mac/app/main-mac.js).
writeFileSync(join(OUT, "logo-512.png"), render(512));

const sizes = [...new Set(LAYOUT.map(([, s]) => s))].sort((a, b) => a - b);
console.log(`icns: ${entries.length} entries (${sizes.join("/")} px) -> mac/assets/GenClipStudio.icns  ${Math.round(file.length / 1024)} KB`);
console.log("dock: mac/assets/logo-512.png");
