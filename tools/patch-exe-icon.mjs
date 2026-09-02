// Replace the icon resources of a Windows PE executable, in place.
//
//   node tools/patch-exe-icon.mjs <exe> [icon-dir]
//
// This exists so the portable build ships an .exe that wears the GenClip logo in
// Explorer, in Alt-Tab and on a taskbar pin, rather than the stock Electron atom.
// electron.exe is a plain PE file with an ordinary .rsrc section — there is
// nothing to install and nothing to download to change that.
//
// The trick that makes it safe: we only ever write over the icon bytes that are
// ALREADY there, and shrink the recorded size. Nothing moves. Growing .rsrc, or
// adding a resource entry, would mean relocating a section and rewriting every
// RVA that points past it — that is where a hand-rolled resource editor goes
// wrong, so this one refuses instead. Electron reserves 1320/5160/11560/18963
// bytes for its four icons and our whole icon set is under 4 KB, so the four
// sizes Windows actually asks for (16/32/48/256) fit with room to spare.
//
// PNG inside RT_ICON is deliberate, not a shortcut: Windows has read PNG icon
// images since Vista, and it saves writing a bottom-up DIB encoder with its
// separate 1-bit AND mask — the part of the classic format that is easy to get
// subtly, invisibly wrong.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RT_ICON = 3;
const RT_GROUP_ICON = 14;

// Largest first: each is tried against the biggest remaining slot, so if a slot
// is ever too small it is the LEAST useful size that gets dropped.
const WANT = [256, 48, 32, 16];

/** Walk the .rsrc tree, returning one record per leaf. */
function readResources(buf) {
  const peOff = buf.readUInt32LE(0x3c);
  const numSec = buf.readUInt16LE(peOff + 6);
  const optSize = buf.readUInt16LE(peOff + 20);
  const secTable = peOff + 24 + optSize;

  let rsrc = null;
  for (let i = 0; i < numSec; i += 1) {
    const o = secTable + i * 40;
    const name = buf.toString("ascii", o, o + 8).replace(/\0+$/, "");
    if (name === ".rsrc") {
      rsrc = { vaddr: buf.readUInt32LE(o + 12), rawPtr: buf.readUInt32LE(o + 20) };
      break;
    }
  }
  if (!rsrc) throw new Error("no .rsrc section — not a resource-bearing PE");

  const base = rsrc.rawPtr;
  const leaves = [];
  const walk = (off, path) => {
    const named = buf.readUInt16LE(base + off + 12);
    const ids = buf.readUInt16LE(base + off + 14);
    for (let i = 0; i < named + ids; i += 1) {
      const e = base + off + 16 + i * 8;
      const nameOrId = buf.readUInt32LE(e);
      const child = buf.readUInt32LE(e + 4);
      // The high bit distinguishes a string name from an integer id, and on the
      // child pointer it distinguishes a subdirectory from a data entry.
      const id = (nameOrId & 0x80000000) ? -1 : nameOrId;
      if (child & 0x80000000) walk(child & 0x7fffffff, path.concat(id));
      else {
        const entry = base + child;               // IMAGE_RESOURCE_DATA_ENTRY
        const rva = buf.readUInt32LE(entry);
        leaves.push({
          path: path.concat(id),
          sizeField: entry + 4,                   // where to write the new length
          dataAt: base + (rva - rsrc.vaddr),      // where the bytes live in the file
          size: buf.readUInt32LE(entry + 4),
        });
      }
    }
  };
  walk(0, []);
  return { leaves, peOff, optSize };
}

/** Width/height read straight out of the PNG's IHDR. */
function pngSize(png) {
  if (png.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  return { w: png.readUInt32BE(16), h: png.readUInt32BE(20) };
}

/**
 * The GRPICONDIR that tells Windows which RT_ICON ids exist and how big each is.
 * Byte-for-byte the same layout as an .ico file header, except each entry ends
 * with a 2-byte resource id instead of a 4-byte file offset.
 */
function groupIcon(entries) {
  const out = Buffer.alloc(6 + entries.length * 14);
  out.writeUInt16LE(0, 0);
  out.writeUInt16LE(1, 2);                        // type: icon
  out.writeUInt16LE(entries.length, 4);
  entries.forEach(({ id, w, h, bytes }, i) => {
    const o = 6 + i * 14;
    out[o] = w >= 256 ? 0 : w;                    // 0 means 256 — a byte can't say 256
    out[o + 1] = h >= 256 ? 0 : h;
    out[o + 2] = 0;                               // palette size (0 = truecolour)
    out[o + 3] = 0;
    out.writeUInt16LE(1, o + 4);                  // colour planes
    out.writeUInt16LE(32, o + 6);                 // bits per pixel
    out.writeUInt32LE(bytes, o + 8);
    out.writeUInt16LE(id, o + 12);
  });
  return out;
}

/**
 * Windows ignores a stale checksum for a user-mode exe, but a wrong one is the
 * kind of detail that makes a security scanner or a signing step object later,
 * and it is a dozen lines to get right.
 */
function peChecksum(buf, checksumAt) {
  let sum = 0;
  for (let i = 0; i < buf.length - 1; i += 2) {
    if (i === checksumAt) { i += 2; }             // the field reads as zero
    if (i >= buf.length - 1) break;
    sum += buf.readUInt16LE(i);
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  if (buf.length % 2) sum += buf[buf.length - 1];
  sum = (sum & 0xffff) + (sum >>> 16);
  sum = (sum & 0xffff) + (sum >>> 16);
  return (sum + buf.length) >>> 0;
}

export function patchExeIcon(exePath, iconDir) {
  const buf = readFileSync(exePath);
  const { leaves, peOff, optSize } = readResources(buf);

  // path is [type, name/id, language].
  const slots = leaves.filter((l) => l.path[0] === RT_ICON).sort((a, b) => b.size - a.size);
  const groups = leaves.filter((l) => l.path[0] === RT_GROUP_ICON);
  if (!slots.length) throw new Error("the exe has no RT_ICON resources to replace");
  if (!groups.length) throw new Error("the exe has no RT_GROUP_ICON directory to rewrite");

  const icons = WANT.map((size) => {
    const data = readFileSync(join(iconDir, `logo-${size}.png`));
    return { size, data, ...pngSize(data) };
  });

  const written = [];
  for (const slot of slots) {
    const next = icons.find((ic) => !written.some((w) => w.size === ic.size) && ic.data.length <= slot.size);
    if (!next) break;                             // more slots than icons: leave the rest as-is
    buf.fill(0, slot.dataAt, slot.dataAt + slot.size);
    next.data.copy(buf, slot.dataAt);
    buf.writeUInt32LE(next.data.length, slot.sizeField);
    written.push({ id: slot.path[1], w: next.w, h: next.h, bytes: next.data.length, size: next.size });
  }
  if (written.length !== icons.length) {
    // Not fatal — Windows scales whatever it is given — but a silently missing
    // 256px entry is exactly the sort of thing you only notice in the large-icon
    // view months later.
    console.warn(`[icon] warning: only ${written.length}/${icons.length} sizes fit the existing slots`);
  }

  // Every leftover RT_ICON slot is now an id the group no longer lists. Zeroing
  // its recorded size keeps 37 KB of the old Electron artwork from riding along
  // in the shipped binary as unreferenced, still-decodable image data.
  for (const slot of slots.slice(written.length)) {
    buf.fill(0, slot.dataAt, slot.dataAt + slot.size);
    buf.writeUInt32LE(0, slot.sizeField);
  }

  const dir = groupIcon(written);
  for (const group of groups) {
    if (dir.length > group.size) throw new Error(`group icon directory grew (${dir.length} > ${group.size})`);
    buf.fill(0, group.dataAt, group.dataAt + group.size);
    dir.copy(buf, group.dataAt);
    buf.writeUInt32LE(dir.length, group.sizeField);
  }

  // CheckSum sits at offset 64 of the optional header, which starts right after
  // the 24-byte COFF header.
  const checksumAt = peOff + 24 + 64;
  if (optSize >= 68) {
    buf.writeUInt32LE(0, checksumAt);
    buf.writeUInt32LE(peChecksum(buf, checksumAt), checksumAt);
  }

  writeFileSync(exePath, buf);
  return { replaced: written.map((w) => w.size), cleared: slots.length - written.length };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("patch-exe-icon.mjs")) {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const exe = process.argv[2];
  if (!exe) {
    console.error("usage: node tools/patch-exe-icon.mjs <exe> [icon-dir]");
    process.exit(1);
  }
  const res = patchExeIcon(exe, process.argv[3] || join(HERE, "..", "assets"));
  console.log(`icon: replaced ${res.replaced.join("/")} in ${exe}` + (res.cleared ? ` (${res.cleared} unused slot(s) cleared)` : ""));
}
