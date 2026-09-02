// AI voiceover. Text in, an audio file on disk out.
//
// Two providers, both confirmed in ref7 (ref/APK01 CLIP_PRODUCTION.md §4):
//   google      Gemini TTS — the app's own default
//   openrouter  POST /v1/audio/speech
// ref7 also lists Edge TTS over a websocket. Left out on purpose: it is an
// undocumented endpoint of a consumer product with no terms covering this use,
// and the two above already cover the job with a key the operator owns.
//
// The script is written first (a caption is not a script — one is read, the
// other is spoken), then synthesised. Both steps are skippable independently so
// a TTS failure never costs the video.

import { writeFileSync } from "node:fs";
import * as store from "./store.mjs";
import { ask, PROVIDER_LABEL } from "./ai.mjs";

export const TTS_PROVIDERS = ["google", "openrouter"];

const DEFAULT_MODEL = {
  // ref7's default is a gemini TTS preview model; the stable public id is used
  // here so a fresh install works without the operator hunting for a preview name.
  google: "gemini-2.5-flash-preview-tts",
  openrouter: "openai/gpt-4o-mini-tts",
};

// Gemini's prebuilt voices. Names are the API's own; the labels say what they
// sound like, because "Kore" tells an operator nothing.
export const GOOGLE_VOICES = [
  ["Zephyr", "สดใส กระฉับกระเฉง"],
  ["Puck", "ร่าเริง เป็นกันเอง"],
  ["Charon", "ทุ้ม น่าเชื่อถือ"],
  ["Kore", "หนักแน่น ชัดถ้อยชัดคำ"],
  ["Aoede", "นุ่ม ผ่อนคลาย"],
  ["Leda", "สาว สดใส"],
];

export const OPENROUTER_VOICES = [
  ["alloy", "กลาง ๆ"], ["echo", "ทุ้ม"], ["fable", "เล่าเรื่อง"],
  ["onyx", "ทุ้มลึก"], ["nova", "สดใส"], ["shimmer", "นุ่ม"],
];

function cfg() {
  const ai = store.settings().ai || {};
  return {
    provider: TTS_PROVIDERS.includes(ai.ttsProvider) ? ai.ttsProvider : "google",
    model: String(ai.ttsModel || "").trim(),
    voice: String(ai.ttsVoice || "").trim(),
    keys: ai.keys || {},
  };
}

function keyFor(provider) {
  const key = String(cfg().keys[provider] || "").trim();
  if (!key) throw new Error(`ยังไม่ได้ใส่ API key ของ ${PROVIDER_LABEL[provider] || provider} (เสียงพากย์)`);
  return key;
}

// A spoken line is not a written caption: no hashtags, no emoji, no "กดลิงก์ใต้
// คลิป", and short enough to fit the video it rides on. ~2.2 Thai words/second
// is the working figure, so the word budget is derived from the clip length
// rather than left to the model to guess.
const SCRIPT_SYSTEM = [
  "คุณเขียนบทพูดสั้น ๆ สำหรับพากย์วิดีโอรีวิวสินค้า ภาษาไทย",
  "เขียนให้พูดออกเสียงได้ลื่น เป็นภาษาพูด ไม่ใช่ภาษาเขียน",
  "ห้ามใส่แฮชแท็ก อิโมจิ เครื่องหมายพิเศษ หรือคำสั่งให้กดลิงก์",
  "ห้ามกล่าวเกินจริง ห้ามอ้างสรรพคุณทางการแพทย์",
  "ตอบเป็นข้อความบทพูดล้วน ไม่ต้องมีคำอธิบายหรือเครื่องหมายคำพูด",
].join("\n");

/** Turn a product + its review comments into something worth saying out loud. */
export async function script({ product, comments = [], seconds = 20, signal } = {}) {
  const name = String(product?.name || "").trim();
  if (!name) throw new Error("ไม่มีชื่อสินค้า");
  const words = Math.max(12, Math.round(seconds * 2.2));

  const useful = comments.map((c) => String(c || "").trim()).filter((c) => c.length >= 8).slice(0, 6);
  const prompt = [
    `ชื่อสินค้า: ${name}`,
    useful.length ? `\nรีวิวจริงจากผู้ซื้อ:\n${useful.map((c) => `- ${c}`).join("\n")}` : "",
    `\nเขียนบทพูดยาวประมาณ ${words} คำ (พูดจบใน ~${Math.round(seconds)} วินาที)`,
  ].filter(Boolean).join("\n");

  const out = await ask({ system: SCRIPT_SYSTEM, prompt, maxTokens: 400, signal });
  return out.text.replace(/[#*_`]/g, "").trim();
}

/** Gemini returns raw PCM, which needs a WAV header before ffmpeg will read it. */
function wavHeader(dataLength, { sampleRate = 24000, channels = 1, bits = 16 } = {}) {
  const buf = Buffer.alloc(44);
  const byteRate = sampleRate * channels * (bits / 8);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataLength, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);          // PCM chunk size
  buf.writeUInt16LE(1, 20);           // format = PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(channels * (bits / 8), 32);
  buf.writeUInt16LE(bits, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataLength, 40);
  return buf;
}

/** Parse `audio/L16;codec=pcm;rate=24000` into what wavHeader needs. */
function pcmRate(mime) {
  const m = /rate=(\d+)/.exec(String(mime || ""));
  return m ? Number(m[1]) : 24000;
}

/**
 * Synthesise `text` to `destPath`. Returns `{path, provider, model, voice, bytes}`.
 * The extension of destPath is ignored — the real container is decided here and
 * returned, because Gemini gives PCM and OpenRouter gives mp3.
 */
export async function speak({ text, destPath, signal } = {}) {
  const line = String(text || "").trim();
  if (!line) throw new Error("ไม่มีข้อความให้พากย์");
  const c = cfg();
  const model = c.model || DEFAULT_MODEL[c.provider];

  if (c.provider === "google") {
    const key = keyFor("google");
    const voice = c.voice || GOOGLE_VOICES[0][0];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const res = await fetch(url, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: line }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
        },
      }),
    });
    const body = await res.text();
    if (!res.ok) {
      let detail = body.slice(0, 200);
      try { detail = JSON.parse(body)?.error?.message || detail; } catch { /* not JSON */ }
      throw new Error(`Google TTS: HTTP ${res.status} — ${detail}`);
    }
    const part = JSON.parse(body)?.candidates?.[0]?.content?.parts?.find((x) => x.inlineData);
    if (!part) throw new Error("Google TTS: ไม่ได้เสียงกลับมา");
    const pcm = Buffer.from(part.inlineData.data, "base64");
    // Raw PCM with no header — ffmpeg would need every parameter spelled out on
    // the command line. A WAV header carries them in the file instead.
    const out = destPath.replace(/\.[^.]+$/, "") + ".wav";
    writeFileSync(out, Buffer.concat([wavHeader(pcm.length, { sampleRate: pcmRate(part.inlineData.mimeType) }), pcm]));
    return { path: out, provider: "google", model, voice, bytes: pcm.length };
  }

  const key = keyFor("openrouter");
  const voice = c.voice || OPENROUTER_VOICES[0][0];
  const res = await fetch("https://openrouter.ai/api/v1/audio/speech", {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "x-title": "GenClip Studio" },
    body: JSON.stringify({ model, input: line, voice, response_format: "mp3" }),
  });
  if (!res.ok) {
    const body = await res.text();
    let detail = body.slice(0, 200);
    try { detail = JSON.parse(body)?.error?.message || detail; } catch { /* not JSON */ }
    throw new Error(`OpenRouter TTS: HTTP ${res.status} — ${detail}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const out = destPath.replace(/\.[^.]+$/, "") + ".mp3";
  writeFileSync(out, buf);
  return { path: out, provider: "openrouter", model, voice, bytes: buf.length };
}

/** Speak one short sentence, for the preview button on the ตั้งค่า page. */
export const PREVIEW_LINE = "สวัสดีค่ะ นี่คือตัวอย่างเสียงพากย์จาก GenClip Studio";

export function voicesFor(provider) {
  return provider === "openrouter" ? OPENROUTER_VOICES : GOOGLE_VOICES;
}

export function defaultModelFor(provider) {
  return DEFAULT_MODEL[provider] || "";
}
