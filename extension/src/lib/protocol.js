// GenClip wire protocol — bridge <-> extension <-> web UI.
//
// MIRROR of shared/protocol.mjs. Keep every value below identical to that file.

export const PROTOCOL_VERSION = 1;
export const SERVICE = "genclip";

// The bridge binds loopback only and walks this range until it finds a free port.
// The extension scans the SAME range, so the two always rendezvous without config.
// Deliberately a different base from ref1's 24242 so a GenClip bridge and a
// BlueSPite bridge can run side by side on one machine; the /ext/hello handshake
// checks `service` too, so neither extension can latch onto the wrong bridge.
export const DEFAULT_PORT = 24342;
export const PORT_SCAN_SPAN = 20;

// Which lane on the bridge a message belongs to. This extension serves BOTH: the
// Shopee/Flow work on "main", and TikTok on "tiktok" — one Chrome profile should
// install one GenClip extension, and the account page identifies a profile by its
// extension's installId, so splitting TikTok into a second install in the same
// profile would report one browser as two.
export const CHANNEL = { MAIN: "main", TIKTOK: "tiktok" };

export const MSG = {
  // extension -> bridge
  EXT_HELLO: "ext.hello",
  EXT_STATUS: "ext.status",   // tab/login availability per site
  EXT_RESULT: "ext.result",   // reply to a COMMAND (correlated by id)
  EXT_ERROR: "ext.error",
  EXT_PROGRESS: "ext.progress",

  // bridge -> extension
  COMMAND: "ext.command",
  EXT_PING: "ext.ping",       // keepalive; receiving it also keeps the MV3 SW awake

  // web UI <-> bridge
  UI_HELLO: "ui.hello",
  UI_STATE: "ui.state",       // full snapshot (extension link, products, jobs, settings)
  LOG: "log",

  SCAN_RUN: "scan.run",             // UI -> bridge: scan pasted product link(s)
  SCAN_RESULT: "scan.result",
  PRODUCT_DELETE: "product.delete",
  PRODUCT_CLEAR: "product.clear",

  JOB_SUBMIT: "job.submit",         // UI -> bridge: queue a generate job (does NOT auto-run)
  JOB_CANCEL: "job.cancel",
  JOB_RETRY: "job.retry",
  JOBS_CLEAR: "jobs.clear",
  QUEUE_RUN: "queue.run",
  QUEUE_STOP: "queue.stop",

  PRESET_SAVE: "preset.save",       // UI -> bridge: create/update one prompt preset
  PRESET_DELETE: "preset.delete",
  SETTINGS_UPDATE: "settings.update",
};

// Actions carried inside an MSG.COMMAND envelope. The extension dispatches on these.
export const ACTION = {
  PING: "ping",
  STATUS: "status",                 // which sites have a usable logged-in tab
  SHOPEE_SEARCH: "shopee.search",   // keyword -> ranked item list (api/v4/search/search_items)
  SHOPEE_PRODUCT: "shopee.productPage", // itemid/shopid -> navigate Shopee PDP and read rendered product
  SHOPEE_OFFER: "shopee.offer",     // affiliate commission lookup by KEYWORD (api/v3/offer/product/list)
  // One product's affiliate detail, by item id. Nothing constructs that request:
  // the offer page is opened and its OWN api/v3/offer/product call is captured
  // (ref5/Shop Tool does exactly this) — see offerItem() in content/shopee.js.
  SHOPEE_OFFER_ITEM: "shopee.offerItem",
  SHOPEE_REVIEWS: "shopee.reviews", // buyer review VIDEOS from the comments (api/v2/item/get_ratings)
  FLOW_ENSURE_TAB: "flow.ensureTab",
  // The actual Flow HTTP calls (session/project/upload/generate/poll/resolve) run
  // BRIDGE-SIDE (server/flow-client.mjs, plain Node fetch — no CORS concept there
  // at all), not from the browser page. A cross-origin POST from inside the Flow
  // tab to aisandbox-pa.googleapis.com carries an Authorization header, which
  // disqualifies it from being a CORS-simple request no matter the Content-Type —
  // a real preflight always happens, and if that's rejected the browser's fetch()
  // fails as a bare, undiagnosable "Failed to fetch". So the extension only
  // harvests the two things that genuinely need a real tab:
  FLOW_HARVEST_COOKIES: "flow.harvestCookies",  // Flow session cookie, as a Cookie header string
  FLOW_MINT_CAPTCHA: "flow.mintCaptcha",        // { action } -> { token } via grecaptcha.enterprise in the real tab
  // A Flow room, created by the PAGE rather than by us.
  //
  // labs.google/fx/api/trpc/project.createProject is gone — it answers 404, and
  // ref1's own source records the move: "Flow moved off labs.google's REST API
  // onto flow.google.com's Boq batchexecute RPC". That RPC needs three values
  // (`at`, `f.sid`, `bl`) that exist only inside the loaded Flow page, so the
  // call has to be made from there. No reCAPTCHA is involved.
  FLOW_ROOM_CREATE: "flow.roomCreate",
  // Current Flow initial-video RPC captured from the supplied HAR files.
  FLOW_VIDEO_SUBMIT: "flow.videoSubmit",
          // { title } -> { projectId }
  // One hop of the "ต่อเนื่อง (Extended)" chain: extend an existing clip by one
  // more clip, generated from that clip's own last frame.
  //
  // Page-side for the same reason FLOW_ROOM_CREATE is — it is the Boq RPC
  // `fZytfe` on flow.google.com and needs `at`/`f.sid`/`bl`, which exist only
  // inside the loaded page. UNLIKE the room RPC it DOES carry a reCAPTCHA token,
  // because it starts a generation: the caller mints one with FLOW_MINT_CAPTCHA
  // first and passes it in, rather than the extension minting one of its own.
  //
  // { projectId, sourceMediaId, sceneId, prompt, captchaToken, videoModel,
  //   position, aspect } -> { mediaId, mediaName, projectId, workflowId, sceneId }
  FLOW_EXTEND_SUBMIT: "flow.extendSubmit",

  // ---- TikTok (run on CHANNEL.TIKTOK, by lib/tiktok-core.js) ----
  TIKTOK_ACCOUNTS: "tiktok.accounts",
  TIKTOK_CAPTURE: "tiktok.capture",
  TIKTOK_LABEL: "tiktok.label",
  TIKTOK_STAGE: "tiktok.stage",
  TIKTOK_PUBLISH: "tiktok.publish",
  TIKTOK_PING: "tiktok.ping",
  TIKTOK_TABS: "tiktok.tabs",        // { action } -> { token } via grecaptcha.enterprise in the real tab
};

// Job lifecycle.
export const JOB = {
  QUEUED: "queued",
  RUNNING: "running",
  DONE: "done",
  FAILED: "failed",
  CANCELLED: "cancelled",
};

export function envelope(type, data = {}, id = "") {
  return { v: PROTOCOL_VERSION, service: SERVICE, type, id, data };
}
