// GenClip catalog — providers, models, and the 6 "รายละเอียดคลิป" direction lists.
//
// ONE source of truth: this file is an ES module imported by BOTH the bridge
// (node, server/*.mjs) and the web UI (<script type="module">, served at
// /shared/catalog.mjs). Do not fork it into a browser copy.
//
// Provenance of the model codenames — these are the values sent to the provider, so
// they must stay exact:
//   * abra_r2v_{4,6,8,10}s          Omni Flash        (ref1 create-project-client.tsx OMNI_FLASH_VARIANTS)
//   * veo_3_1_r2v_lite_low_priority Veo 3.1 Lite ฟรี  (ref1 flow-direct-adapter.py VEO_R2V_LOW_PRIORITY_MODEL, cost 0)
//   * veo_3_1_r2v_lite              Veo 3.1 Lite      (ref1 flow-direct-adapter.py VEO_R2V_MODEL)
//   * veo_3_1_i2v_lite / _low_priority / _s_fast_portrait_ultra  (ref6 app.js FLOW_VID_*)
//   * NARWHAL / GEM_PIX_2 / IMAGEN_3_5   Flow image models (ref6 app.js FLOW_IMAGE_MODELS)
//
// Default family is I2V (image, then video from that image) — matches ref6's own
// PRIMARY "Clip 8s" mode exactly ("สร้างภาพก่อน แล้วต่อเป็นวิดีโอทันที", per its own
// note string). R2V (Omni Flash + Veo Lite, batchAsyncGenerateVideoReferenceImages —
// product photos straight in as referenceImages, no image step) stays selectable as
// a faster/cheaper alternative, just not the default.

// ---------------------------------------------------------------- image models
export const FLOW_IMAGE_MODELS = [
  { id: "BELUGA", label: "BELUGA (Nano Banana 2)" },
  { id: "GEM_PIX_2", label: "Nano Banana Pro" },
  { id: "IMAGEN_3_5", label: "Imagen 4" },
];

// ---------------------------------------------------------------- video models
// family: "r2v" takes referenceImages (the product photos) directly.
//         "i2v" needs a generated start frame first (startImageMediaId).
// credits: per clip, as observed on Flow Ultra x20. `free: true` = 0 credits.
// tiers:   which account tiers offer it. "x20" alone = Ultra x20 only.
// extendModel: which model เพิ่มฉากแบบต่อเนื่อง continues THIS clip with. Flow does
//         not let you extend with an arbitrary model — the hop model is decided by
//         the family the first scene was generated in (operator's rule; they own
//         the account). Declared per entry rather than sniffed off the id
//         (startsWith("abra"), endsWith("_low_priority")) on purpose: a name rule
//         answers confidently for a model nobody has checked, and a new
//         abra_r2v_12s would silently inherit an answer instead of failing the
//         completeness test in tools/check-extended.mjs. REQUIRED on every entry.
export const FLOW_VIDEO_MODELS = [
  {
    id: "abra_r2v_4s", label: "Omni Flash 4s", group: "Omni Flash",
    family: "r2v", seconds: 4, credits: 7, tiers: ["x20", "x5", "below"],
    extendModel: "abra_extension",
  },
  {
    id: "abra_r2v_6s", label: "Omni Flash 6s", group: "Omni Flash",
    family: "r2v", seconds: 6, credits: 10, tiers: ["x20", "x5", "below"],
    extendModel: "abra_extension",
  },
  {
    id: "abra_r2v_8s", label: "Omni Flash 8s", group: "Omni Flash",
    family: "r2v", seconds: 8, credits: 12, tiers: ["x20", "x5", "below"],
    extendModel: "abra_extension",
  },
  {
    id: "abra_r2v_10s", label: "Omni Flash 10s", group: "Omni Flash",
    family: "r2v", seconds: 10, credits: 15, tiers: ["x20", "x5", "below"],
    extendModel: "abra_extension",
  },
  {
    id: "veo_3_1_r2v_lite_low_priority", label: "Veo 3.1 Lite ฟรี 8s", group: "Veo 3.1",
    family: "r2v", seconds: 8, credits: 0, free: true, tiers: ["x20"],
    extendModel: "veo_3_1_extension_lite_low_priority",
    note: "0 เครดิต — คิวช้ากว่า และมีเฉพาะบัญชี Ultra x20",
  },
  {
    id: "veo_3_1_r2v_lite", label: "Veo 3.1 Lite 8s", group: "Veo 3.1",
    family: "r2v", seconds: 8, credits: 5, tiers: ["x20", "x5", "below"],
    extendModel: "veo_3_1_extension_lite",
  },
  {
    id: "veo_3_1_i2v_lite_low_priority", label: "Veo 3.1 I2V Lite ฟรี 8s", group: "Veo 3.1 · I2V",
    family: "i2v", seconds: 8, credits: 0, free: true, tiers: ["x20"],
    extendModel: "veo_3_1_extension_lite_low_priority",
    note: "0 เครดิต — คิวช้ากว่า และมีเฉพาะบัญชี Ultra x20",
  },
  {
    // Default: matches ref6's own primary "Clip 8s" mode exactly — image first
    // (generateImage), then video FROM that image (startVideoFromImage), not
    // reference-to-video. Kept as veo_3_1_i2v_lite (not the free _low_priority
    // variant) so the default works on every account tier, not just Ultra x20.
    id: "veo_3_1_i2v_lite", label: "Veo 3.1 I2V Lite 8s", group: "Veo 3.1 · I2V",
    family: "i2v", seconds: 8, credits: 5, tiers: ["x20", "x5", "below"],
    extendModel: "veo_3_1_extension_lite",
    recommended: true,
  },
  {
    id: "veo_3_1_i2v_s_fast_portrait_ultra", label: "Veo 3.1 I2V Fast 8s", group: "Veo 3.1 · I2V",
    family: "i2v", seconds: 8, credits: 10, tiers: ["x20", "x5", "below"],
    extendModel: "veo_3_1_extension_lite",
  },
];

// The operator's chosen starting point: the free R2V Lite tier, so a fresh
// install runs at no credit cost until a paid model is picked on purpose.
export const DEFAULT_VIDEO_MODEL = "veo_3_1_r2v_lite_low_priority";
export const DEFAULT_IMAGE_MODEL = "BELUGA";

// How many jobs the queue runner is allowed to run at once. 150 matches ref1's own
// ceiling exactly — bridge/project-runner.mjs's Google Flow claim query is
// `LIMIT 150`, and it fires every claimed item immediately with no pacing at all
// (see runner.mjs's header comment).
//
// EVERY MODEL CAN RUN AT ANY CONCURRENCY. There used to be a list here
// (CONCURRENT_SAFE_MODELS) that allowed only two R2V models above 1 slot, on the
// reasoning that I2V adds a generateImage() call per job and so roughly doubles
// Flow traffic per slot. That was GenClip's own guess at a safe limit, never
// something ref1 does — ref1 restricts nothing here — and it is the operator's
// account and quota being spent, so the call is theirs. Removed on their
// instruction. The extra I2V traffic is still real: if Flow starts rate-limiting,
// the lever is a lower concurrency, not a shorter model list.
export const MAX_CONCURRENCY = 150;
export const DEFAULT_CONCURRENCY = 10;

// AutomateTik's Storyboard builder generates an image in either mode. Text Mode
// allows a headline on the first image; No Text Mode keeps the image free of
// added advertising text. Later scenes use No Text rules.
export const TEXT_MODES = [
  { id: "withText", label: "มีข้อความ (AI คิดหัวข้อโฆษณา)" },
  { id: "noText", label: "ไม่มีข้อความ (ภาพไม่มีตัวหนังสือเพิ่ม)" },
];
export const DEFAULT_TEXT_MODE = "withText";

// How extra scenes are made. The COUNT and the RUNNING TIME are the same either
// way — two scenes is 2 × 8 = 16 seconds in both — only how the clips come into
// existence differs:
//
//   separate  every scene is generated on its own from its own start frame, and
//             the files are joined at the end. The person and the room can drift
//             between scenes because nothing ties them together.
//   extended  each scene is generated by handing Flow the PREVIOUS CLIP and asking
//             it to continue from that clip's last frame — one continuous take.
//             Capped at 3 scenes, and the last scene is always the closing/CTA
//             template (EXTENDED_FUNCTION_GUIDE.md).
export const SCENE_MODES = [
  { id: "separate", label: "เพิ่มฉากไม่ต่อเนื่อง" },
  { id: "extended", label: "เพิ่มฉากแบบต่อเนื่อง" },
];
export const DEFAULT_SCENE_MODE = "separate";
/** Flow's own limit on how far one clip can be extended. */
export const MAX_EXTENDED_SCENES = 3;

/**
 * What each extend model costs, kept beside every other model's cost so nobody has
 * to go read the runner to find out what a continuous take is charged at.
 *
 * Deliberately NOT members of FLOW_VIDEO_MODELS: that array is the dropdown, and
 * these are never chosen by the operator — the hop model follows from whichever
 * model generated the FIRST scene (see `extendModel` on each entry above). Putting
 * them in the list would offer models that cannot be used for scene 1.
 *
 * WHAT IS KNOWN vs WHAT IS GUESSED, per field:
 *   * the id→id mapping is stated by the operator, who runs the account.
 *   * `credits: 0, free: true` on veo_3_1_extension_lite_low_priority is also
 *     stated by the operator. The other two have NOT been measured, so they say
 *     `credits: null` — "not known" — rather than inheriting the free one's 0.
 *     This block used to be one entry that claimed `credits: 0, free: true` for
 *     the whole feature; that was true of the free lane only, and reading it as
 *     the price of เพิ่มฉากแบบต่อเนื่อง on an Omni Flash job was a lie about the
 *     operator's money.
 *   * `tiers` is absent everywhere rather than guessed. The `_low_priority` name
 *     puts one of these in the same family as this file's other free x20-only
 *     models, so "Ultra x20 only" is the obvious assumption — and it is only an
 *     assumption. Writing it would make the UI hide เพิ่มฉากแบบต่อเนื่อง from
 *     accounts that may well be able to run it. Measure, then fill in.
 */
export const EXTEND_MODEL_INFO = {
  abra_extension: {
    id: "abra_extension",
    label: "Omni Flash Extension",
    credits: null,
    note: "ยังไม่ได้วัดว่าคิดกี่เครดิตต่อการต่อฉาก",
  },
  veo_3_1_extension_lite_low_priority: {
    id: "veo_3_1_extension_lite_low_priority",
    label: "Veo 3.1 Extension Lite ฟรี",
    credits: 0,
    free: true,
    note: "0 เครดิตต่อการต่อฉาก — คิวช้ากว่า (low priority) · ยังไม่ได้ตรวจว่าบัญชีระดับใดใช้ได้บ้าง",
  },
  veo_3_1_extension_lite: {
    id: "veo_3_1_extension_lite",
    label: "Veo 3.1 Extension Lite",
    credits: null,
    note: "ยังไม่ได้วัดว่าคิดกี่เครดิตต่อการต่อฉาก",
  },
};

/** One place that decides what a stored value means, so the UI, the submit path
 *  and the runner cannot drift. Anything unrecognised is the old behaviour. */
export function sceneMode(value) {
  return value === "extended" ? "extended" : DEFAULT_SCENE_MODE;
}

/**
 * Which model เพิ่มฉากแบบต่อเนื่อง continues a clip with, given the model that
 * generated the FIRST scene. One place, so the runner and anything that wants to
 * show the operator the price cannot disagree.
 *
 *   Omni Flash   abra_r2v_{4,6,8,10}s          → abra_extension
 *   Veo ฟรี      *_lite_low_priority           → veo_3_1_extension_lite_low_priority
 *   Veo ที่เหลือ  veo_3_1_r2v_lite, _i2v_lite,
 *                _i2v_s_fast_portrait_ultra    → veo_3_1_extension_lite
 *
 * UNLIKE sceneMode() and characterMode() above, this THROWS on anything it does
 * not recognise instead of falling back. Those two read a stored UI toggle where a
 * wrong guess costs nothing — you get separate scenes, the job still finishes. This
 * value goes out ON THE WIRE as the hop's videoModel. A guess is wrong in exactly
 * two ways, and both cost the operator money:
 *   * a model Flow rejects kills the chain AFTER scene 1 has been generated and
 *     paid for, and the error names the fallback rather than the real mistake; and
 *   * a fallback that happens to be accepted bills a model the operator never
 *     chose — the free lane's model is free, the other two are not.
 * A missing `extendModel` is a catalog bug, and it should be loud at the first job
 * that hits it, not quietly billed. The runner already throws one screen earlier
 * for an unknown job.videoModel, so this is the same treatment of the same input.
 */
export function extendedModelFor(videoModelId) {
  const model = videoModel(videoModelId);
  if (!model) throw new Error(`ไม่รู้จักโมเดลวิดีโอ "${videoModelId}" จึงไม่รู้ว่าต้องต่อฉากด้วยโมเดลใด`);
  if (!model.extendModel) {
    throw new Error(`โมเดล "${model.id}" ยังไม่ได้กำหนดโมเดลสำหรับต่อฉาก `
      + "(extendModel ใน shared/catalog.mjs)");
  }
  return model.extendModel;
}

// Whether the person in the clip is pinned down before the scenes are generated.
//
// "random" is what GenClip did for its whole life: `character` was a line of TEXT
// in each scene's prompt, so Flow invented a new face per scene and a 3-scene clip
// showed three different people. That is the DEFAULT — it is one fewer image call
// per job, and for a product where the person barely appears it is fine.
//
// "same" generates one portrait first (runner phase 0) and hands it to every scene
// as a reference image, so it is the same person throughout. Costs one extra image
// generation per job.
export const CHARACTER_MODES = [
  { id: "random", label: "สุ่มตัวละคร (ไม่เจนภาพตัวละคร)" },
  { id: "same", label: "ใช้ตัวละครตัวเดียวกัน (เจนภาพตัวละครก่อน)" },
];
export const DEFAULT_CHARACTER_MODE = "same";

/** One place that decides what a stored value means, so the UI, the submit path
 *  and the runner cannot drift. Both ids are honoured as written; only an
 *  unrecognised value falls to the default — when that default became "same",
 *  a stored "random" must NOT be upgraded to an extra image call. */
export function characterMode(value) {
  return value === "same" || value === "random" ? value : DEFAULT_CHARACTER_MODE;
}

export function videoModel(id) {
  return FLOW_VIDEO_MODELS.find((m) => m.id === id) || null;
}

// Models offered for an account tier. Unknown/absent tier is treated optimistically as
// x20 (ref6 does the same) so a slow account probe never hides the free option.
export function videoModelsForTier(tier = "x20") {
  const t = ["x20", "x5", "below"].includes(tier) ? tier : "x20";
  return FLOW_VIDEO_MODELS.filter((m) => m.tiers.includes(t));
}

export function modelSeconds(id) {
  return videoModel(id)?.seconds ?? 8;
}

// ------------------------------------------------ aspect ratios (Flow API labels)
export const ASPECTS_VIDEO = [
  { id: "portrait", label: "9:16 (แนวตั้ง)" },
  { id: "landscape", label: "16:9" },
];
export const ASPECTS_IMAGE = [
  { id: "portrait", label: "9:16" },
  { id: "landscape", label: "16:9" },
  { id: "square", label: "1:1" },
];

// --------------------------------------------- รายละเอียดคลิป (creative direction)
// Ported from ref6 triple_bot_app/webui/style-options.js — the (id, ชื่อไทย) pairs are
// kept verbatim so prompts built here match the ones already proven in production.
export const STYLE_OPTIONS = {
  videoStyle: [
    ["default", "AI เลือกให้"],
    ["silent-product", "ถือสินค้า (ไม่พูด)"],
    ["factory-line", "โรงงานผลิต"],
    ["department-store", "ห้างสรรพสินค้า"],
    ["department-store-holding", "ถือสินค้าในห้างสรรพสินค้า"],
    ["warehouse", "โกดัง"],
    ["warehouse-holding", "ถือสินค้าในโกดัง"],
    ["dance", "เต้น"],
    ["beach", "ทะเล"],
    ["summer", "Summer"],
    ["songkran", "สงกรานต์"],
    ["sampheng", "ตลาดสำเพ็ง"],
    ["fancy", "ของลอย"],
    ["authentic", "ใช้งานจริง"],
    ["promotional", "โปรโมท"],
    ["bobblehead", "หัวโต"],
    ["review", "ถือสินค้า"],
    ["live-commerce", "ไลฟ์สด"],
    ["cgi-giant", "CGI สินค้ายักษ์"],
    ["cartoon-3d", "การ์ตูน 3D"],
    ["asmr", "ASMR"],
    ["luxury", "Luxury"],
    ["vlog", "Vlog"],
    ["reaction", "Reaction"],
    ["model", "นายแบบ"],
    ["influencer", "อินฟลูฯ"],
    ["macro", "เนื้อสัมผัส"],
    ["unboxing", "แกะกล่อง"],
    ["mirror-selfie", "หน้ากระจก"],
    ["fashion", "แฟชั่น"],
    ["beauty", "บิวตี้"],
    ["shoes", "รองเท้า"],
    ["furniture", "ของใหญ่"],
    ["tools", "เครื่องมือ"],
  ],
  character: [
    ["young-woman", "สาวสวยยิ้มแย้ม"],
    ["young-man", "หนุ่มหล่อมั่นใจ"],
    ["middle-woman", "ผู้หญิงวัยกลางคน"],
    ["middle-man", "ผู้ชายวัยกลางคน"],
    ["cheerful-girl", "เด็กสาวร่าเริง"],
    ["energetic-guy", "เด็กหนุ่มกระตือรือร้น"],
    ["professional-woman", "นักธุรกิจหญิง"],
    ["professional-man", "นักธุรกิจชาย"],
    ["friendly-mom", "แม่บ้านอบอุ่น"],
    ["cool-dad", "พ่อบ้านเท่ๆ"],
    ["trendy-teen-girl", "วัยรุ่นหญิงทันสมัย"],
    ["trendy-teen-boy", "วัยรุ่นชายทันสมัย"],
    ["elder-woman", "ผู้หญิงสูงวัย"],
    ["elder-man", "ผู้ชายสูงวัย"],
    ["influencer", "อินฟลูเอนเซอร์"],
  ],
  background: [
    ["living-room", "ห้องนั่งเล่นสบายๆ แสงธรรมชาติ"],
    ["garden", "สวนหลังบ้าน บรรยากาศร่มรื่น"],
    ["cafe", "ร้านกาแฟน่านั่ง"],
    ["bedroom", "ห้องนอนอบอุ่น"],
    ["balcony", "ระเบียงบ้าน วิวสวย"],
    ["kitchen", "ครัวสะอาด สว่าง"],
    ["office", "ออฟฟิศทันสมัย"],
    ["beach", "ริมชายหาด ฟ้าสวย"],
    ["park", "สวนสาธารณะ ท้องฟ้าใส"],
    ["shopping-mall", "ห้างสรรพสินค้า"],
    ["rooftop", "ดาดฟ้าวิวเมือง"],
    ["studio", "สตูดิโอถ่ายรูป"],
    ["restaurant", "ร้านอาหารหรูหรา"],
    ["gym", "ฟิตเนสสมัยใหม่"],
    ["library", "ห้องสมุดเงียบสงบ"],
    ["home-office-minimal", "โฮมออฟฟิศสไตล์มินิมอล"],
    ["modern-living", "ห้องรับแขกโมเดิร์น"],
    ["japanese-workspace", "ห้องทำงานสไตล์ญี่ปุ่น"],
    ["reading-corner", "มุมอ่านหนังสือริมหน้าต่าง"],
    ["vintage-cafe", "คาเฟ่วินเทจบรรยากาศดี"],
    ["loft-kitchen", "ห้องครัวโมเดิร์นสไตล์ลอฟท์"],
    ["minimal-bedroom", "ห้องนอนมินิมอลสีขาว"],
    ["poolside-resort", "ริมสระน้ำบรรยากาศรีสอร์ท"],
    ["white-sand-beach", "หาดทรายขาวน้ำทะเลใส"],
    ["mountain-view", "ภูเขาวิวสวย"],
    ["forest", "ป่าไม้บรรยากาศร่มรื่น"],
    ["flower-garden", "สวนดอกไม้สีสันสดใส"],
    ["showroom", "โชว์รูมสินค้าทันสมัย"],
    ["luxury-hotel", "โรงแรมหรูบรรยากาศดี"],
    ["spa", "สปาผ่อนคลาย"],
  ],
  speakingStyle: [
    ["Enthusiastic", "ตื่นเต้น"],
    ["Professional", "มืออาชีพ"],
    ["Friendly", "เป็นมิตร"],
    ["Energetic", "มีพลัง"],
    ["Calm", "สงบ"],
    ["Persuasive", "โน้มน้าว"],
    ["Humorous", "ตลกขบขัน"],
    ["Informative", "ให้ข้อมูล"],
    ["Dramatic", "ดราม่า"],
    ["Casual", "สบายๆ"],
    ["Rapper", "แร็พเปอร์"],
  ],
  voiceType: [
    ["male-teen", "ชายวัยรุ่น"],
    ["male-young", "ชายหนุ่ม"],
    ["male-adult", "ชายวัยกลางคน"],
    ["male-elder", "ชายสูงอายุ"],
    ["male-deep", "ชายเสียงทุ้ม"],
    ["male-high", "ชายเสียงสูง"],
    ["male-energetic", "ชายกระตือรือร้น"],
    ["male-calm", "ชายเสียงนุ่มสุขุม"],
    ["male-presenter", "พิธีกรชาย"],
    ["male-narrator", "นักพากย์ชาย"],
    ["female-teen", "หญิงวัยรุ่น"],
    ["female-young", "หญิงสาว"],
    ["female-adult", "หญิงวัยกลางคน"],
    ["female-elder", "หญิงสูงอายุ"],
    ["female-sweet", "หญิงเสียงหวาน"],
    ["female-clear", "หญิงเสียงใส"],
    ["female-energetic", "หญิงกระตือรือร้น"],
    ["female-soft", "หญิงเสียงนุ่มนวล"],
    ["female-presenter", "พิธีกรหญิง"],
    ["female-narrator", "นักพากย์หญิง"],
  ],
  speechContentStyle: [
    ["promo-explain", "สายบอกโปร"],
    ["decision-push", "เน้นการตัดสินใจ"],
    ["product-story", "เล่าสินค้า"],
    ["detailed", "พูดรายละเอียด"],
    ["isan", "พูดอีสาน"],
  ],
};

// Ordered [key, form label] — drives the dropdowns in the Generate form, in order.
export const DIRECTION_FIELDS = [
  ["videoStyle", "Video Style"],
  ["character", "Character"],
  ["background", "Background"],
  ["speakingStyle", "Speaking Style"],
  ["voiceType", "ลักษณะเสียง"],
  ["speechContentStyle", "สไตล์บทพูด"],
];

// A blank pick means "unconstrained — let the model decide".
export const DIR_BLANK = ["", "AI เลือกให้"];
// Free-text override: the operator picks "กำหนดเอง" and the value is stored as
// `custom:<text>` (mirrors ref6 style_options.CUSTOM_PREFIX).
export const CUSTOM_PREFIX = "custom:";
export const MAX_CUSTOM_DIRECTION_LEN = 300;

export function isCustomValue(v) {
  return typeof v === "string" && v.startsWith(CUSTOM_PREFIX);
}
export function customValueText(v) {
  return isCustomValue(v) ? v.slice(CUSTOM_PREFIX.length).trim() : "";
}
export function styleLabel(field, id) {
  if (isCustomValue(id)) return customValueText(id);
  const hit = (STYLE_OPTIONS[field] || []).find(([key]) => key === id);
  return hit ? hit[1] : id;
}
