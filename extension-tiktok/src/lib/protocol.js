// GenClip wire protocol — TikTok extension side.
//
// MIRROR of shared/protocol.mjs (an extension cannot import from outside its own
// root, and this is the SECOND root, so the same values now live in three files).
// The values below must stay identical in all three. `npm run check` compares them
// and fails the build on drift — that check exists because the failure it catches
// is invisible: a DEFAULT_PORT that disagrees just means nothing ever connects,
// with no error anywhere to say why.

export const PROTOCOL_VERSION = 1;
export const SERVICE = "genclip";

export const DEFAULT_PORT = 24342;
export const PORT_SCAN_SPAN = 20;

// This extension's lane on the bridge. Sent on every hello, poll and status so the
// bridge queues TikTok commands here and Shopee/Flow commands to the other one.
export const CHANNEL = "tiktok";

export const MSG = {
  EXT_HELLO: "ext.hello",
  EXT_STATUS: "ext.status",
  EXT_RESULT: "ext.result",
  EXT_ERROR: "ext.error",
  COMMAND: "ext.command",
};

// Actions this extension answers. The bridge routes anything named `tiktok.*`
// here; `ping` and `status` are understood by both extensions and are addressed by
// channel instead of by name.
export const ACTION = {
  PING: "ping",
  STATUS: "status",

  // ---- no tab needed: cookie-authed JSON, called straight from the worker ----
  TIKTOK_ACCOUNTS: "tiktok.accounts",
  TIKTOK_CAPTURE: "tiktok.capture",
  TIKTOK_LABEL: "tiktok.label",

  // ---- real tab required: TikTok Studio has no API worth calling ----
  TIKTOK_STAGE: "tiktok.stage",
  TIKTOK_PUBLISH: "tiktok.publish",
  TIKTOK_PING: "tiktok.ping",
  TIKTOK_TABS: "tiktok.tabs",
};

export const TIKTOK_FINALIZE = {
  NONE: "",
  POST: "post",
  PRIVATE: "private",
  DRAFT: "draft",
  SCHEDULE: "schedule",
};

export function envelope(type, data = {}, id = "") {
  return { v: PROTOCOL_VERSION, service: SERVICE, type, id, data };
}
