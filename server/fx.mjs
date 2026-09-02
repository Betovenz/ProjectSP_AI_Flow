// The fx library — ref7's 12 effects, rebuilt as ffmpeg filter chains.
//
// ref7 (ref/APK01, CLIP_PRODUCTION.md §6) runs these through Android's Media3
// Transformer: an OverlayEffect per item, a Presentation for the output size,
// audioProcessors for music and voiceover. None of that exists here — this is
// ffmpeg on a PC — so each effect is re-expressed as filter-graph syntax that
// produces the same result. What is ported exactly is the SET, the flag names,
// and the rule that the random ones (rhythm, transition, sfx, motion) are drawn
// from one seeded generator so a clip is reproducible.
//
//   fx_rhythm     shot lengths follow a rhythm instead of being equal
//   fx_transition xfade between shots, type drawn from the seed
//   fx_flash      a brightness spike across the cut
//   fx_motions    Ken Burns move over the shot (9 kinds)
//   fx_frame      coloured border
//   fx_progress   progress bar bound to playback time
//   fx_intro      opening card
//   fx_outro      closing / CTA card
//   fx_textfade   caption fading in and out
//   fx_kinetic    caption revealed word by word
//   fx_templates  which of the 6 caption layouts to use
//   fx_intro_sfx  a whoosh at the top, mixed under the music
//
// ref7 seeds with java.util.Random; here the seed is the job's orderNumber, so
// re-running a job to debug it produces the SAME cut rather than a new one.

export const FX_KEYS = [
  "rhythm", "transition", "flash", "motions", "frame", "progress",
  "intro", "outro", "textfade", "kinetic", "templates", "introSfx",
];

export const FX_LABEL = {
  rhythm: "จังหวะตัดไม่เท่ากัน",
  transition: "ทรานซิชันตอนตัด",
  flash: "แฟลชตอนตัด",
  motions: "กล้องเคลื่อน (Ken Burns)",
  frame: "กรอบสีเน้น",
  progress: "แถบความคืบหน้า",
  intro: "การ์ดเปิด",
  outro: "การ์ดปิด / CTA",
  textfade: "แคปชั่นเฟดเข้า",
  kinetic: "แคปชั่นเด้งทีละคำ",
  templates: "เลย์เอาต์แคปชั่น",
  introSfx: "เสียงเปิดต้นคลิป",
  overlay: "กรอบวิดีโอ",
};

/** Effects that need a text card, and therefore Chromium (see text-render.mjs). */
export const FX_NEEDS_TEXT = new Set(["intro", "outro", "textfade", "kinetic"]);

/**
 * Deterministic PRNG (mulberry32). Seeded from the order number so a re-run of
 * the same job cuts identically — the whole point of seeding rather than calling
 * Math.random(), which would make a bug report unreproducible.
 */
export function rngFrom(seedText) {
  let h = 1779033703 ^ String(seedText).length;
  for (let i = 0; i < String(seedText).length; i += 1) {
    h = Math.imul(h ^ String(seedText).charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rng, list) => list[Math.floor(rng() * list.length) % list.length];

// ── fx_rhythm ───────────────────────────────────────────────────────────────
// ref3/AutoGT's smart remix multiplies each shot by a repeating rhythm so cuts
// land unevenly the way an edited clip does, instead of every shot being the
// same length (which reads as a slideshow). Ported from its
// buildShopeeRemixTimeline().
const RHYTHM = [1.12, 0.9, 1.05, 0.82, 1.18, 0.95];

/**
 * Per-shot durations. Without fx_rhythm every shot gets `base`; with it the
 * rhythm is applied and then rescaled so the TOTAL is unchanged — an effect that
 * silently made every video 15% longer would break the caller's own maths.
 */
export function shotDurations(count, base, on, rng) {
  if (!on || count < 2) return Array.from({ length: count }, () => base);
  const offset = Math.floor(rng() * RHYTHM.length);
  const raw = Array.from({ length: count }, (_, i) => base * RHYTHM[(i + offset) % RHYTHM.length]);
  const scale = (base * count) / raw.reduce((a, b) => a + b, 0);
  return raw.map((d) => Math.max(MIN_SHOT, Math.round(d * scale * 100) / 100));
}

/**
 * The shortest a shot is allowed to be. Below this it stops reading as a shot and
 * starts reading as a flash frame — which matters most when a length cap is
 * squeezing everything: the cap should drop clips rather than grind them all into
 * subliminal frames.
 */
export const MIN_SHOT = 1.2;

/**
 * Squeeze a set of shot lengths into a total, without letting any single shot
 * fall under MIN_SHOT.
 *
 * The excess comes off in proportion to how much room each shot HAS above the
 * floor, not in proportion to its length — otherwise a 1.3s shot next to a 12s
 * one gives up the same fraction, hits the floor, and the remainder has to be
 * taken from somewhere anyway. Iterated because each pass can push a shot onto
 * the floor and hand its share back to the others.
 */
export function fitDurations(list, budget) {
  let d = list.slice();
  for (let pass = 0; pass < 40; pass += 1) {
    const over = d.reduce((a, b) => a + b, 0) - budget;
    if (over <= 0.01) break;
    const room = d.map((x) => Math.max(0, x - MIN_SHOT));
    const spare = room.reduce((a, b) => a + b, 0);
    if (spare <= 0.01) break;               // everything is already at the floor
    d = d.map((x, i) => x - over * (room[i] / spare));
  }
  return d.map((x) => Math.round(Math.max(MIN_SHOT, x) * 100) / 100);
}

// ── fx_motions ──────────────────────────────────────────────────────────────
// ref7's nine camera moves. Expressed as zoompan, whose `z`/`x`/`y` take
// expressions in `on` (output frame number) — so the move is defined once and
// runs for however many frames the shot has.
const MOTIONS = ["zoomIn", "zoomOut", "panLeft", "panRight", "panUp", "panDown", "diagonal", "punchIn", "drift"];

/**
 * A zoompan chain for one shot.
 *
 * Only applied to STILL sources. On video it re-times the footage and the result
 * is a crop wandering over a moving picture, which looks like a rendering fault
 * — ref7 uses it on images for the same reason, and the caller enforces it.
 */
export function motionFilter(kind, { w, h, fps }, seconds) {
  const frames = Math.max(1, Math.round(seconds * fps));
  const zMax = 1.18;
  const step = (zMax - 1) / frames;
  // zoompan samples from a pre-scaled source; scaling up first is what keeps the
  // output sharp instead of magnifying the already-downscaled frame.
  const pre = `scale=${w * 2}:${h * 2}:force_original_aspect_ratio=increase,crop=${w * 2}:${h * 2}`;
  const c = { zIn: `min(1+${step}*on,${zMax})`, zOut: `max(${zMax}-${step}*on,1)` };
  const centre = { x: "iw/2-(iw/zoom/2)", y: "ih/2-(ih/zoom/2)" };

  const table = {
    zoomIn:   { z: c.zIn,  ...centre },
    zoomOut:  { z: c.zOut, ...centre },
    punchIn:  { z: `min(1+${step * 2.4}*on,${zMax + 0.1})`, ...centre },
    drift:    { z: `1+${step * 0.4}*on`, x: `iw/2-(iw/zoom/2)+sin(on/${fps})*18`, y: centre.y },
    panLeft:  { z: String(zMax), x: `(iw-iw/zoom)*(1-on/${frames})`, y: centre.y },
    panRight: { z: String(zMax), x: `(iw-iw/zoom)*(on/${frames})`, y: centre.y },
    panUp:    { z: String(zMax), x: centre.x, y: `(ih-ih/zoom)*(1-on/${frames})` },
    panDown:  { z: String(zMax), x: centre.x, y: `(ih-ih/zoom)*(on/${frames})` },
    diagonal: { z: String(zMax), x: `(iw-iw/zoom)*(on/${frames})`, y: `(ih-ih/zoom)*(on/${frames})` },
  };
  const m = table[kind] || table.zoomIn;
  return `${pre},zoompan=z='${m.z}':x='${m.x}':y='${m.y}':d=${frames}:s=${w}x${h}:fps=${fps}`;
}

export function pickMotion(rng) { return pick(rng, MOTIONS); }

// ── fx_flash ────────────────────────────────────────────────────────────────
/**
 * A 3-frame brightness spike at the END of a shot, so the lift lands ON the cut.
 * `enable` keeps it off the rest of the shot — applying eq to every frame would
 * just brighten the whole clip.
 */
export function flashFilter(seconds, fps) {
  const at = Math.max(0, seconds - 3 / fps);
  return `eq=brightness=0.28:enable='between(t,${at.toFixed(3)},${seconds.toFixed(3)})'`;
}

// ── fx_frame ────────────────────────────────────────────────────────────────
/** A coloured border. `t=fill` on four thin boxes rather than one `drawbox`
 *  outline, because drawbox's own thickness grows inward AND outward. */
export function frameFilter({ w, h }, colour = "0x1668e3") {
  const t = Math.round(Math.min(w, h) * 0.012);
  return [
    `drawbox=x=0:y=0:w=${w}:h=${t}:color=${colour}@0.95:t=fill`,
    `drawbox=x=0:y=${h - t}:w=${w}:h=${t}:color=${colour}@0.95:t=fill`,
    `drawbox=x=0:y=0:w=${t}:h=${h}:color=${colour}@0.95:t=fill`,
    `drawbox=x=${w - t}:y=0:w=${t}:h=${h}:color=${colour}@0.95:t=fill`,
  ].join(",");
}

// ── fx_progress ─────────────────────────────────────────────────────────────
/**
 * A bar whose width is bound to `t/total`. Applied to the CONCATENATED video,
 * not per shot — a bar that resets at every cut measures nothing.
 */
export function progressFilter({ w, h }, totalSeconds, colour = "0xffffff") {
  const barH = Math.max(4, Math.round(h * 0.005));
  const y = h - barH;
  return [
    `drawbox=x=0:y=${y}:w=${w}:h=${barH}:color=black@0.35:t=fill`,
    `drawbox=x=0:y=${y}:w='${w}*t/${totalSeconds.toFixed(3)}':h=${barH}:color=${colour}@0.92:t=fill`,
  ].join(",");
}

// ── fx_transition ───────────────────────────────────────────────────────────
// ref7 draws the transition type at random per clip. This is the subset of
// ffmpeg's xfade types that reads as intentional on vertical phone footage —
// the wipes and slides. The exotic ones (pixelize, hlslice) look like glitches.
const XFADES = ["fade", "wipeleft", "wiperight", "wipeup", "wipedown", "slideleft", "slideright", "smoothleft", "circleopen", "dissolve"];

export function pickTransition(rng) { return pick(rng, XFADES); }
export const TRANSITION_SECONDS = 0.35;

/**
 * Chain N normalised shots together with xfade.
 *
 * xfade takes exactly two inputs and OVERLAPS them, so each join shortens the
 * result by the transition length — the offsets below account for that as they
 * accumulate. Returns the filter string plus the real output duration, which the
 * caller needs for fx_progress and for its own progress reporting.
 */
export function xfadeGraph(durations, rng, fps) {
  const d = TRANSITION_SECONDS;
  const parts = [];
  let prev = "[0:v]";
  let elapsed = durations[0];
  for (let i = 1; i < durations.length; i += 1) {
    const out = i === durations.length - 1 ? "[vx]" : `[x${i}]`;
    const offset = Math.max(0, elapsed - d);
    parts.push(`${prev}[${i}:v]xfade=transition=${pickTransition(rng)}:duration=${d}:offset=${offset.toFixed(3)}${out}`);
    prev = out;
    // Each join starts `d` before the previous shot ended, so the next offset
    // walks from where THIS shot actually lands, not from the running sum.
    elapsed = offset + durations[i];
  }
  const total = durations.reduce((a, b) => a + b, 0) - d * (durations.length - 1);
  return { filter: parts.join(";"), total, fps };
}

// ── fx_textfade / fx_kinetic ────────────────────────────────────────────────
/**
 * Overlay a rendered PNG card with a fade in and out.
 *
 * The card is a BAND, not a full-frame canvas (text-render.mjs explains why), so
 * the caller supplies the y it reported and this only handles the timing.
 */
export function textOverlayFilter({ start, duration, fadeIn = 0.35, fadeOut = 0.35 }) {
  const end = start + duration;
  return {
    // Applied to the overlay INPUT before compositing.
    pre: `format=rgba,fade=t=in:st=0:d=${fadeIn}:alpha=1,fade=t=out:st=${Math.max(0, duration - fadeOut).toFixed(3)}:d=${fadeOut}:alpha=1,setpts=PTS-STARTPTS+${start.toFixed(3)}/TB`,
    // And on the overlay filter itself, so the card is only composited while due.
    enable: `between(t,${start.toFixed(3)},${end.toFixed(3)})`,
  };
}

/**
 * Split a caption into the cumulative word groups fx_kinetic reveals.
 * "ก ข ค" -> ["ก", "ก ข", "ก ข ค"], each shown for an equal slice.
 */
export function kineticSteps(text, seconds, maxSteps = 6) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const per = Math.max(1, Math.ceil(words.length / maxSteps));
  const steps = [];
  for (let i = per; i <= words.length; i += per) steps.push(words.slice(0, i).join(" "));
  if (steps[steps.length - 1] !== words.join(" ")) steps.push(words.join(" "));
  const slice = seconds / steps.length;
  return steps.map((t, i) => ({ text: t, start: i * slice, duration: slice }));
}

// ── fx_templates ────────────────────────────────────────────────────────────
export function pickTemplate(rng, templates) { return pick(rng, templates); }

// ── fx_intro_sfx ────────────────────────────────────────────────────────────
/**
 * A synthesised whoosh, so no sample library has to ship with the app. Three
 * shapes drawn from the seed; each is an ffmpeg lavfi source, mixed under the
 * first second of audio.
 */
const SFX = {
  // A falling sine — the classic transition whoosh.
  whoosh: "sine=frequency=1200:duration=0.55,afade=t=out:st=0.15:d=0.4,atempo=1.0,asetrate=44100*0.7,aresample=44100",
  // Short filtered noise burst.
  swish: "anoisesrc=d=0.45:c=pink:a=0.35,highpass=f=900,afade=t=out:st=0.1:d=0.35",
  // Two-tone rise.
  riser: "sine=frequency=420:duration=0.6,afade=t=in:st=0:d=0.5,volume=0.5",
};

export function pickSfx(rng) { return pick(rng, Object.keys(SFX)); }
export function sfxSource(kind) { return SFX[kind] || SFX.whoosh; }

/** Normalise whatever the settings hold into a complete, boolean fx set. */
export function readFx(raw = {}) {
  const on = {};
  for (const k of FX_KEYS) on[k] = Boolean(raw[k]);
  return on;
}

/** Which enabled effects cannot run, and why — so the UI can say so up front. */
export function unavailable(fx, { canRenderText, hasStills }) {
  const out = [];
  if (!canRenderText) {
    const blocked = [...FX_NEEDS_TEXT].filter((k) => fx[k]);
    if (blocked.length) out.push({ keys: blocked, reason: "ต้องเปิดผ่าน GenClip Studio (Electron) เพราะข้อความไทยเรนเดอร์ด้วย Chromium" });
  }
  if (fx.motions && !hasStills) {
    out.push({ keys: ["motions"], reason: "ใช้ได้กับภาพนิ่งเท่านั้น — คลิปรีวิวเป็นวิดีโออยู่แล้ว จะถูกข้าม" });
  }
  return out;
}
