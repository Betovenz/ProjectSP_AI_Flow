// One text-generation interface over four providers.
//
// ref7's clip pipeline (ref/APK01/CLIP_PRODUCTION.md §3) writes the caption with
// an LLM and offers openai / gemini / openrouter; Anthropic is added here because
// it was asked for. They differ in three ways that matter and nothing else:
// where the key goes, what the request body looks like, and where the text sits
// in the reply. `ask()` normalises all three so callers never branch on provider.
//
// Runs BRIDGE-SIDE. Keys must never reach the renderer — server/bridge.mjs's
// snapshot() sends a has/hasn't boolean per provider, never the value.

import * as store from "./store.mjs";

// The three the operator asked for. Anthropic was supported here for a while and
// is gone from this list on purpose — nothing pointed at it and every screen that
// offered it made the settings page longer without making it more capable. The
// request shape it needed (system prompt as a top-level field, x-api-key header)
// is the only thing that was special about it, so re-adding is a small change.
export const PROVIDERS = ["openai", "google", "openrouter"];

export const PROVIDER_LABEL = {
  openai: "OpenAI",
  google: "Google Gemini",
  openrouter: "OpenRouter",
};

// Cheap, fast, current models — a caption is a couple of sentences, so the
// flagship tiers are wasted money here. Overridable per provider in settings.
export const DEFAULT_MODEL = {
  openai: "gpt-4o-mini",
  google: "gemini-2.0-flash",
  openrouter: "openai/gpt-4o-mini",
};

// Where a provider tells you the key is wrong. Worth naming precisely, because
// "401" alone sends people re-reading their prompt instead of their key.
const AUTH_STATUS = new Set([401, 403]);

function keyFor(provider) {
  const key = String(store.settings().ai?.keys?.[provider] || "").trim();
  if (!key) throw new Error(`ยังไม่ได้ใส่ API key ของ ${PROVIDER_LABEL[provider] || provider}`);
  return key;
}

function modelFor(provider, override) {
  return String(override || store.settings().ai?.captionModel || "").trim() || DEFAULT_MODEL[provider];
}

async function readJson(res, provider) {
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* provider returned HTML or nothing */ }

  if (!res.ok) {
    // Every one of these nests its message differently; try each shape rather
    // than dumping raw JSON at the operator.
    const detail = json?.error?.message
      || json?.error?.[0]?.message
      || json?.message
      || (Array.isArray(json?.error) ? json.error[0]?.message : "")
      || text.slice(0, 200);
    if (AUTH_STATUS.has(res.status)) {
      throw new Error(`${PROVIDER_LABEL[provider]}: API key ใช้ไม่ได้ (HTTP ${res.status}) — ${detail}`);
    }
    if (res.status === 429) {
      throw new Error(`${PROVIDER_LABEL[provider]}: โดน rate limit (HTTP 429) — ${detail}`);
    }
    throw new Error(`${PROVIDER_LABEL[provider]}: HTTP ${res.status} — ${detail}`);
  }
  if (!json) throw new Error(`${PROVIDER_LABEL[provider]}: ตอบกลับไม่ใช่ JSON`);
  return json;
}

/**
 * Send a prompt, get text back. `signal` makes it abortable so a cancelled job
 * does not sit waiting on a provider.
 */
export async function ask({ provider, system = "", prompt, model, maxTokens = 600, signal } = {}) {
  const stored = store.settings().ai?.provider;
  const which = PROVIDERS.includes(provider) ? provider
    : PROVIDERS.includes(stored) ? stored
      : "openai";
  const key = keyFor(which);
  const useModel = modelFor(which, model);
  if (!String(prompt || "").trim()) throw new Error("prompt ว่าง");

  if (which === "google") {
    // Gemini takes the key as a query parameter, wraps everything in `contents`,
    // and calls the system prompt `systemInstruction`.
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(useModel)}:generateContent?key=${encodeURIComponent(key)}`;
    const res = await fetch(url, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: maxTokens },
      }),
    });
    const json = await readJson(res, which);
    const parts = json.candidates?.[0]?.content?.parts || [];
    return { text: parts.map((p) => p.text || "").join("").trim(), model: useModel, provider: which };
  }

  // openai and openrouter share the chat-completions shape exactly — only the
  // host differs, which is the whole reason OpenRouter is a drop-in.
  const base = which === "openrouter"
    ? "https://openrouter.ai/api/v1/chat/completions"
    : "https://api.openai.com/v1/chat/completions";
  const messages = [];
  if (system) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: prompt });

  const res = await fetch(base, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
      // OpenRouter asks callers to identify themselves; harmless to OpenAI.
      ...(which === "openrouter" ? { "x-title": "GenClip Studio" } : {}),
    },
    body: JSON.stringify({ model: useModel, max_tokens: maxTokens, messages }),
  });
  const json = await readJson(res, which);
  return { text: (json.choices?.[0]?.message?.content || "").trim(), model: useModel, provider: which };
}

/**
 * Prove a key works, as cheaply as the provider allows.
 *
 * Deliberately a real generation rather than a models-list call: a key can list
 * models and still be refused for completions (no credit, wrong project, model
 * not enabled), and "the settings page said OK but every caption fails" is worse
 * than no check at all. Capped at a handful of tokens so the cost is noise.
 */
export async function testProvider(provider, { signal } = {}) {
  const startedAt = Date.now();
  try {
    const out = await ask({
      provider,
      prompt: "Reply with the single word: ok",
      maxTokens: 8,
      signal,
    });
    return {
      ok: true,
      provider,
      model: out.model,
      ms: Date.now() - startedAt,
      reply: out.text.slice(0, 40),
    };
  } catch (err) {
    return { ok: false, provider, ms: Date.now() - startedAt, error: err.message };
  }
}

/** Which providers have a key saved — never the keys themselves. */
export function keyPresence() {
  const keys = store.settings().ai?.keys || {};
  return Object.fromEntries(PROVIDERS.map((p) => [p, Boolean(String(keys[p] || "").trim())]));
}

/**
 * Write the post caption and hashtags for one product.
 *
 * Fed the buyer review comments that came with the clips, not just the product
 * title — the whole point of a review remix is that real buyers already said the
 * convincing thing, and a caption written from the listing copy reads like an ad
 * while one written from the comments reads like the video looks. ref7's clip
 * pipeline does the same (CLIP_PRODUCTION.md §3: product_summary + caption_idea).
 *
 * Returns `{caption, hashtags}` — hashtags always normalised to lead with "#" and
 * capped, because a model asked for hashtags will happily return twenty.
 */
const CAPTION_SYSTEM = [
  "คุณเขียนแคปชั่นขายของสำหรับวิดีโอรีวิวสินค้าบน TikTok/Reels ภาษาไทย",
  "สั้น 1-2 บรรทัด อ่านจบในหนึ่งลมหายใจ ชวนให้กดดูของ",
  "น้ำเสียงเหมือนคนที่ใช้จริงมาบอกต่อ ไม่ใช่สคริปต์โฆษณา",
  "ห้ามกล่าวเกินจริง ห้ามอ้างสรรพคุณทางการแพทย์ ห้ามใส่ราคา",
  "ตอบเป็น JSON เท่านั้น ไม่ต้องมีข้อความอื่นหรือ markdown fence",
].join("\n");

const MAX_HASHTAGS = 5;

/**
 * Generic tags used ONLY to reach five when a title has fewer usable words than
 * that. Deliberately neutral — nothing about price, quality or effect, because a
 * tag the app invented must not make a claim the seller did not.
 */
const TAG_FILLER = [
  "#รีวิวสินค้า", "#ของน่าใช้", "#บอกต่อ", "#ช้อปปิ้งออนไลน์",
  "#รีวิวจากคนใช้จริง", "#ของใช้ในบ้าน", "#เลือกของ",
];

/** Longer than this and it stops being a tag anyone would type or read. */
const TAG_MAX_LEN = 24;

/** Junk that shows up in every Shopee title and makes a terrible hashtag. */
const TAG_STOP = new Set([
  "cod", "sale", "hot", "new", "set", "pcs", "pc", "cm", "mm", "kg", "g", "ml",
  "ซม", "มม", "กรัม", "กก", "ชิ้น", "อัน", "ชุด", "แพ็ค", "แพค", "ใบ", "คู่",
  "ราคา", "ถูก", "ลด", "แถม", "ฟรี", "ส่ง", "ด่วน", "และ", "หรือ", "ที่", "ของ", "แบบ",
]);

/**
 * Hashtags built from the product title alone — no API key, no network.
 *
 * A Shopee title is already a keyword-stuffed phrase list ("ตุ๊กตาหมีสีน้ำเงิน
 * ขนนุ่มพิเศษ น่ากอดสุดๆ"), so the words a seller chose to attract search ARE the
 * hashtags. Numbers, units and the usual listing noise are dropped, because
 * "#25ซม" helps nobody.
 *
 * Picked with a seed from the item id rather than freshly at random: the same
 * product gets the same tags every time it is captioned, so a re-run is
 * comparable and a screenshot in a bug report still matches.
 */
export function hashtagsFromName(name, seed = "") {
  const words = String(name || "")
    .replace(/[|,/\\()[\]{}"'“”‘’<>!?•·:;+*=~@^&%$]/g, " ")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^[-–—.]+|[-–—.]+$/g, "").trim())
    .filter((w) => w.length >= 2
      && !/^\d/.test(w)                       // sizes, counts, model numbers
      && !/^\d+[a-zA-Zก-๙]*$/.test(w)
      && !TAG_STOP.has(w.toLowerCase()));

  const uniq = [...new Set(words)];

  // Seeded shuffle (mulberry32, same generator the fx use) over the surplus.
  let h = 1779033703 ^ String(seed || name).length;
  for (let i = 0; i < String(seed || name).length; i += 1) {
    h = Math.imul(h ^ String(seed || name).charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  const rng = () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pool = uniq.slice();
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  // The first word of a title is almost always what the thing IS, so it is kept
  // whatever the shuffle says — a tag set without the product type is useless.
  const first = uniq[0];
  const rest = pool.filter((w) => w !== first).slice(0, MAX_HASHTAGS - 1);
  const tags = (uniq.length ? [first, ...rest] : []).map((w) => `#${w}`);

  // Five was asked for. A short title ("หมูแผ่นกรอบ 210กรัม") yields one usable
  // word, so the rest come from the neutral filler — rotated by the same seed so
  // two products in a row do not carry an identical tail.
  const offset = Math.floor(rng() * TAG_FILLER.length);
  for (let i = 0; tags.length < MAX_HASHTAGS && i < TAG_FILLER.length; i += 1) {
    const tag = TAG_FILLER[(offset + i) % TAG_FILLER.length];
    if (!tags.some((t) => t.toLowerCase() === tag.toLowerCase())) tags.push(tag);
  }
  return tags;
}

/** Is any provider actually usable right now? */
function haveKey() {
  return Object.values(keyPresence()).some(Boolean);
}

export async function caption({ product, comments = [], signal } = {}) {
  const name = String(product?.name || "").trim();
  if (!name) throw new Error("ไม่มีชื่อสินค้า");

  // No key, no failure: hashtags come straight off the title. Refusing outright
  // left every card reading "เขียนไม่ได้" in red, which is not what "no AI
  // configured" should look like — the post still needs tags either way.
  if (!haveKey()) {
    return {
      caption: "",
      hashtags: hashtagsFromName(name, product?.itemid || ""),
      model: "", provider: "", offline: true,
    };
  }

  // Only the comments that say something. A one-word "ดีค่ะ" adds nothing and
  // spends tokens.
  const useful = comments
    .map((c) => String(c || "").trim())
    .filter((c) => c.length >= 8)
    .slice(0, 8);

  const prompt = [
    `ชื่อสินค้า: ${name}`,
    product?.categories?.length ? `หมวด: ${product.categories.map((c) => c.display_name || c).join(", ")}` : "",
    useful.length
      ? `\nรีวิวจริงจากผู้ซื้อ (ใช้เป็นวัตถุดิบ อย่าลอกทั้งประโยค):\n${useful.map((c) => `- ${c}`).join("\n")}`
      : "\n(ไม่มีคอมเมนต์รีวิว — เขียนจากชื่อสินค้าอย่างเดียว)",
    "",
    `ตอบเป็น JSON: {"caption": "แคปชั่นขายของสั้น ๆ 1-2 บรรทัด", "hashtags": ["#..."]} โดยมีแฮชแท็ก ${MAX_HASHTAGS} อันพอดี`,
  ].filter(Boolean).join("\n");

  const out = await ask({ system: CAPTION_SYSTEM, prompt, maxTokens: 500, signal });

  // Models add ```json fences even when told not to; strip before parsing rather
  // than failing a perfectly good answer on its wrapper.
  const text = out.text.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A model that ignored the format still wrote a usable caption — keep the
    // prose rather than throwing away the call.
    return { caption: text.slice(0, 300), hashtags: [], model: out.model, provider: out.provider, raw: true };
  }

  const hashtags = (Array.isArray(parsed.hashtags) ? parsed.hashtags : [])
    .map((h) => String(h).trim().replace(/^#*/, "#"))
    .filter((h) => h.length > 1)
    .slice(0, MAX_HASHTAGS);
  // Models under-deliver on counts more often than they over-deliver. Five was
  // asked for, so five is what goes out — the shortfall is filled from the title
  // the same way the keyless path does it.
  if (hashtags.length < MAX_HASHTAGS) {
    for (const tag of hashtagsFromName(name, product?.itemid || "")) {
      if (hashtags.length >= MAX_HASHTAGS) break;
      if (!hashtags.some((h) => h.toLowerCase() === tag.toLowerCase())) hashtags.push(tag);
    }
  }

  return {
    caption: String(parsed.caption || "").trim(),
    hashtags,
    model: out.model,
    provider: out.provider,
  };
}

// ───────────────────────────────────────────────────────────── search keywords

const KEYWORD_SYSTEM = [
  "คุณเป็นนักหาสินค้าสำหรับ Shopee Affiliate ประเทศไทย",
  "หน้าที่ของคุณคือคิด 'คำค้น' ที่คนไทยพิมพ์หาสินค้าจริงในแอป Shopee",
  "",
  "กติกา:",
  "- เขียนเป็นภาษาไทยแบบที่คนพิมพ์ค้นจริง เช่น 'เซรั่มวิตซี' ไม่ใช่ 'ผลิตภัณฑ์บำรุงผิวหน้าที่มีวิตามินซี'",
  "- คำละ 1-4 คำ สั้น ตรง เป็นชื่อประเภทสินค้า ไม่ใช่ประโยค",
  "- ห้ามใส่ยี่ห้อที่เป็นแบรนด์เนมหรู และห้ามใส่สินค้าผิดกฎหมาย ยา อาหารเสริมที่อ้างสรรพคุณรักษาโรค",
  "- เน้นสินค้าที่มีคนรีวิวเป็นวิดีโอเยอะ (ของใช้ในบ้าน ความงาม แฟชั่น แก็ดเจ็ต ของกิน)",
  "- ห้ามซ้ำกับรายการที่บอกว่าเคยใช้แล้ว และห้ามซ้ำกันเองในรอบนี้",
  "- ตอบเป็น JSON array ของ string เท่านั้น ไม่ต้องมีคำอธิบายหรือ markdown fence",
].join("\n");

/**
 * Think up a batch of Shopee search keywords.
 *
 * `avoid` is the ledger of everything already produced. It matters more than it
 * looks: ask any model twice for "keywords for Thai Shopee" and it returns very
 * nearly the same twenty both times, so without this the second batch is a
 * no-op that still costs a call. Only the tail is sent — a prompt carrying 600
 * words costs more than it saves, and the recent ones are the ones a model is
 * most likely to reach for again.
 */
export async function keywords({ theme = "", avoid = [], count = 20, signal } = {}) {
  const want = Math.max(1, Math.min(50, Number(count) || 20));
  const recent = avoid.slice(-120);

  const prompt = [
    theme.trim()
      ? `แนวสินค้าที่ต้องการ:\n${theme.trim()}\n\nคิดคำค้นที่อยู่ในแนวเดียวกันหรือใกล้เคียง`
      : "คิดคำค้นสินค้าขายดีบน Shopee ไทย คละหมวดกัน",
    recent.length ? `\nเคยใช้ไปแล้ว ห้ามซ้ำ:\n${recent.join(", ")}` : "",
    `\nตอบเป็น JSON array ของคำค้น ${want} คำ`,
  ].filter(Boolean).join("\n");

  const out = await ask({ system: KEYWORD_SYSTEM, prompt, maxTokens: 700, signal });

  const text = out.text.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();
  let list;
  try {
    const parsed = JSON.parse(text);
    list = Array.isArray(parsed) ? parsed : (parsed.keywords || parsed.words || []);
  } catch {
    // A model that ignored the format usually still wrote one keyword per line or
    // a comma list. Salvaging that beats throwing away a call the operator paid
    // for — the cleanup below is the same either way.
    list = text.split(/[\n,]/);
  }

  const seen = new Set(recent.map((k) => k.toLowerCase()));
  const clean = [];
  for (const raw of list) {
    const kw = String(raw || "")
      .replace(/^\s*[-*\d.)\]]+\s*/, "")     // list bullets and numbering
      .replace(/^["'\s]+|["'\s]+$/g, "")
      .trim();
    if (kw.length < 2 || kw.length > 40) continue;
    if (seen.has(kw.toLowerCase())) continue;
    seen.add(kw.toLowerCase());
    clean.push(kw);
    if (clean.length >= want) break;
  }
  if (!clean.length) throw new Error(`${PROVIDER_LABEL[out.provider]}: คิดคำค้นไม่ได้เลย — ลองเปลี่ยนแนวสินค้าหรือโมเดล`);

  return { keywords: clean, model: out.model, provider: out.provider };
}
