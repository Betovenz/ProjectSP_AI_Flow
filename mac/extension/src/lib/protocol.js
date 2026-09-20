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
  // The actual Flow HTTP calls (project/upload/generate/poll/resolve) run
  // BRIDGE-SIDE (server/flow-client.mjs, plain Node fetch — no CORS concept there
  // at all), not from the browser page. That split predates the flow.google.com
  // rewrite and survived it: the new API is same-origin, so CORS is no longer the
  // reason, but a Node caller still gets no preflight, no page lifecycle and no
  // tab that can be closed mid-job. So the extension harvests the things that
  // genuinely need a real signed-in tab and nothing else:
  FLOW_HARVEST_COOKIES: "flow.harvestCookies",  // -> { cookie, at, bl, sid } — see docs/flow-api-migration.md
  FLOW_MINT_CAPTCHA: "flow.mintCaptcha",        // { action } -> { token } via grecaptcha.enterprise in the real tab
  // One hop of the "ต่อเนื่อง (Extended)" chain, run by the PAGE: the Boq RPC
  // `fZytfe` on flow.google.com, which needs `at`/`f.sid`/`bl` and a reCAPTCHA
  // token minted with FLOW_MINT_CAPTCHA.
  //
  // Listed here so this mirror keeps the same string as shared/protocol.mjs — the
  // whole point of the mirror. NOTE: this copy's own background.js does not
  // implement the case yet (it is on the flow-api.md migration branch of the
  // code, see the FLOW_HARVEST_COOKIES note above), so a mac install answers
  // "ไม่รู้จักคำสั่ง" to it until that port happens.
  FLOW_EXTEND_SUBMIT: "flow.extendSubmit",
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
