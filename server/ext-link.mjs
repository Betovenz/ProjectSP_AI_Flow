// The extension link: every request that touches shopee.co.th, labs.google or
// tiktok.com leaves this process as a *command* that a GenClip extension executes
// inside the operator's own logged-in tab, and comes back as a *result*. The bridge
// never calls a provider directly — that is the whole point of the extension being
// the middleman.
//
// Transport is HTTP long-poll rather than a WebSocket. ref1/ref6 both use WS plus a
// keepalive ping to fight the MV3 service-worker shutdown; long-poll gets the same
// latency with no framing code and no dependency, and a dropped poll is simply
// re-issued by the worker's alarm. Each extension holds one open GET /ext/poll; the
// bridge answers it the moment a command is queued (or with 204 after a timeout).
//
// TWO extensions share this link — the main one (Shopee + Flow) and the TikTok one.
// They do NOT share a queue. There is one outbox and one presence record per
// CHANNEL, and `command()` routes by action, because the failure mode of a single
// shared queue is not slowness: whichever extension polls first takes the command,
// so a `shopee.search` handed to the TikTok extension is simply lost, and the two
// would silently steal roughly half of each other's work.

import { randomUUID } from "node:crypto";
import { CHANNEL, channelFor } from "../shared/protocol.mjs";
import { log } from "./store.mjs";

const POLL_TIMEOUT_MS = 25_000;      // below Chrome's ~30s fetch idle comfort zone
const DEFAULT_CMD_TIMEOUT_MS = 90_000;
const PRESENCE_TTL_MS = 60_000;      // no poll/result within this window => offline

/** In-flight commands, keyed by id. Global: ids are unique across channels, and a
 *  result only needs to find its own promise — not the queue it came from. */
/** @type {Map<string, {resolve:Function, reject:Function, timer:any, action:string, channel:string, sentAt:number}>} */
const pending = new Map();

/** Per-channel queue + who is listening on it. */
function newChannel() {
  return {
    /** @type {Array<{id:string, action:string, data:object, queuedAt:number}>} */
    outbox: [],
    /** @type {Array<{resolve:Function, timer:any}>} */
    waitingPolls: [],
    presence: { lastSeen: 0, installId: "", label: "", version: "", sites: {} },
  };
}

// Only `main` is seeded. Seeding `tiktok` too created a lane that no extension
// ever adopts once they all send an install id — and it then showed up in the
// account page as a permanent, offline, nameless Chrome profile.
const lanes = new Map([[CHANNEL.MAIN, newChannel()]]);

/**
 * A lane is one EXTENSION INSTANCE, not one channel.
 *
 * `main` has exactly one instance so its lane id is just "main". The TikTok side
 * does not: the operator runs several Chrome profiles, each with the extension,
 * each signed into a different TikTok account — that is the whole point of the
 * account page. All of them poll `channel=tiktok`, so a single tiktok lane would
 * put three browsers on one queue and let whichever polled first take a command
 * meant for another profile. Its lane id therefore carries the install:
 *
 *     main                 the Shopee/Flow extension
 *     tiktok:<installId>   one Chrome profile's TikTok extension
 *
 * A TikTok extension that sends no installId gets the bare "tiktok" lane. That is
 * an older build, and one nameless profile is still better than a hang.
 */
function laneId(channel, installId = "") {
  if (channel !== CHANNEL.TIKTOK) return CHANNEL.MAIN;
  return installId ? `${CHANNEL.TIKTOK}:${installId}` : CHANNEL.TIKTOK;
}

/** Lanes are created on first contact — a Chrome profile the bridge has never
 *  seen is a normal thing to happen, not an error. */
function lane(channel, installId = "") {
  const id = laneId(channel, installId);
  if (!lanes.has(id)) lanes.set(id, newChannel());
  return lanes.get(id);
}

/**
 * Every tiktok lane that has actually been in contact.
 *
 * A lane can exist without ever having said hello — `command()` creates one when
 * it is told to address a profile — and reporting those as Chrome profiles would
 * invent browsers that do not exist.
 */
function tiktokLaneIds() {
  return [...lanes.entries()]
    .filter(([k, l]) => (k === CHANNEL.TIKTOK || k.startsWith(`${CHANNEL.TIKTOK}:`)) && l.presence.lastSeen)
    .sort((a, b) => a[1].presence.lastSeen - b[1].presence.lastSeen)
    .map(([k]) => k);
}

function laneStatusById(id) {
  const l = lanes.get(id) || newChannel();
  const { presence, outbox } = l;
  const inFlight = [...pending.values()].filter((e) => e.lane === id).length;
  return {
    channel: id.startsWith(CHANNEL.TIKTOK) ? CHANNEL.TIKTOK : CHANNEL.MAIN,
    lane: id,
    // A lane with a command IN FLIGHT counts as online whatever the clock says.
    // Presence is refreshed by polls and results, and an extension that is BUSY
    // does neither — the TikTok capture can hold one for over two minutes while
    // it waits for someone to finish signing in. Without this the profile blinks
    // หลุด precisely while it is doing the work, which is the worst possible
    // moment to tell the operator their browser disconnected.
    online: inFlight > 0 || Date.now() - presence.lastSeen < PRESENCE_TTL_MS,
    lastSeen: presence.lastSeen,
    installId: presence.installId,
    label: presence.label,
    version: presence.version,
    sites: presence.sites,
    queued: outbox.length,
    inFlight,
  };
}

/**
 * Link status.
 *
 * The MAIN channel's fields stay at the top level. Everything already reading
 * `state.ext.online` means "can we reach Shopee and Flow", and silently redefining
 * that to "is either extension up" would light the indicator green on a machine
 * where the Shopee half is not installed at all.
 */
export function extStatus() {
  const main = laneStatusById(CHANNEL.MAIN);
  const profiles = tiktokLaneIds().map(laneStatusById);
  return {
    ...main,
    channels: {
      [CHANNEL.MAIN]: main,
      // The tiktok "channel" is now a roll-up of every Chrome profile: online when
      // ANY profile is, so a caller asking "can I reach TikTok at all" still gets a
      // straight answer, with the per-profile detail beside it.
      [CHANNEL.TIKTOK]: {
        channel: CHANNEL.TIKTOK,
        online: profiles.some((p) => p.online),
        profiles: profiles.length,
        queued: profiles.reduce((n, p) => n + p.queued, 0),
        inFlight: profiles.reduce((n, p) => n + p.inFlight, 0),
      },
    },
    // One row per Chrome profile that has ever said hello this run.
    tiktokProfiles: profiles,
  };
}

export function noteHello({ installId = "", label = "", version = "", sites = {}, channel = CHANNEL.MAIN } = {}) {
  const { presence } = lane(channel, installId);
  const firstContact = !presence.lastSeen;
  presence.lastSeen = Date.now();
  if (installId) presence.installId = installId;
  if (label) presence.label = label;
  if (version) presence.version = version;
  if (sites && typeof sites === "object") presence.sites = { ...presence.sites, ...sites };
  if (firstContact) {
    const which = channel === CHANNEL.TIKTOK
      ? `TikTok extension (${label || installId.slice(-4) || "?"})`
      : "Extension";
    log(`${which} connected (v${presence.version || "?"})`);
  }
  return extStatus();
}

export function noteSites(sites = {}, channel = CHANNEL.MAIN, installId = "") {
  const { presence } = lane(channel, installId);
  presence.lastSeen = Date.now();
  presence.sites = { ...presence.sites, ...sites };
}

/**
 * Record a profile's new label immediately after a rename.
 *
 * Without this the bridge keeps the old label until the extension's next hello —
 * up to a minute of the account page showing a name the operator just changed,
 * which reads as the rename having failed. The extension has already confirmed
 * the new value, so there is nothing to wait for.
 */
export function noteLabel(installId, label) {
  const { presence } = lane(CHANNEL.TIKTOK, installId);
  if (label) presence.label = label;
}

/** Which Chrome profiles are answering right now. The account page drives every
 *  scan off this list. */
export function tiktokProfiles() {
  return tiktokLaneIds().map(laneStatusById);
}

// ------------------------------------------------------------------ dispatch
/**
 * Queue a command for the extension that can run it, and resolve with its result.
 * Rejects on extension error, timeout, or if that extension has never polled.
 *
 * `channel` (optional) overrides the action-based route. Only needed for the two
 * actions that both extensions understand — `ping` and `status` — where the action
 * name alone cannot say which one is being asked.
 *
 * `signal` (optional) lets a caller cancel while still WAITING on this command —
 * the runner passes each job's own AbortController signal so "ยกเลิก"/"หยุด" reject
 * immediately instead of waiting out the command's up-to-90s timeout. This only
 * stops the BRIDGE from waiting; a command already mid-flight in the extension
 * isn't told to stop (that side has no cancel channel), but any late `settle()`
 * for it lands on an id that is no longer pending and is dropped.
 */
export function command(action, data = {}, timeoutMs = DEFAULT_CMD_TIMEOUT_MS, signal, channel, installId = "") {
  const id = randomUUID();
  const target = channel || channelFor(action);
  const laneKey = laneId(target, installId);
  const l = lane(target, installId);

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("ยกเลิกแล้ว"));

    const timer = setTimeout(() => {
      pending.delete(id);
      const idx = l.outbox.findIndex((c) => c.id === id);
      if (idx >= 0) l.outbox.splice(idx, 1);
      reject(new Error(`${action}: extension ไม่ตอบใน ${Math.round(timeoutMs / 1000)} วินาที`));
    }, timeoutMs);

    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const onAbort = () => {
      pending.delete(id);
      const idx = l.outbox.findIndex((c) => c.id === id);
      if (idx >= 0) l.outbox.splice(idx, 1);
      done();
      reject(new Error("ยกเลิกแล้ว"));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });

    pending.set(id, {
      action,
      channel: target,
      lane: laneKey,
      sentAt: Date.now(),
      resolve: (v) => { done(); resolve(v); },
      reject: (e) => { done(); reject(e); },
      timer,
    });
    l.outbox.push({ id, action, data, queuedAt: Date.now() });
    drainPolls(target, installId);
  });
}

// Hand every queued command to the first waiting poll ON ITS OWN CHANNEL. One
// command per poll response keeps each extension's dispatch loop trivial and
// errors attributable.
function drainPolls(channel, installId = "") {
  const { outbox, waitingPolls } = lane(channel, installId);
  while (outbox.length && waitingPolls.length) {
    const poll = waitingPolls.shift();
    clearTimeout(poll.timer);
    poll.resolve(outbox.shift());
  }
}

/** Long-poll: resolves with a command for this channel, or null when the window expires. */
export function poll(channel = CHANNEL.MAIN, installId = "") {
  const l = lane(channel, installId);
  l.presence.lastSeen = Date.now();
  if (l.outbox.length) return Promise.resolve(l.outbox.shift());
  return new Promise((resolve) => {
    const entry = { resolve: null, timer: null };
    entry.resolve = resolve;
    entry.timer = setTimeout(() => {
      const idx = l.waitingPolls.indexOf(entry);
      if (idx >= 0) l.waitingPolls.splice(idx, 1);
      resolve(null);
    }, POLL_TIMEOUT_MS);
    l.waitingPolls.push(entry);
  });
}

/** Extension reports a command result (ok) or failure (error). */
export function settle({ id, ok, result, error }) {
  const entry = pending.get(id);
  if (!entry) return false;   // already timed out — nothing to settle
  const el = lanes.get(entry.lane);
  if (el) el.presence.lastSeen = Date.now();
  pending.delete(id);
  clearTimeout(entry.timer);
  if (ok) entry.resolve(result ?? {});
  else entry.reject(new Error(String(error || `${entry.action} failed`)));
  return true;
}

/**
 * Fail everything in flight — used when an extension reports a hard reset.
 *
 * Scoped to one channel when given one. A TikTok extension reloading is no reason
 * to fail a Shopee search that is halfway through.
 */
export function abortAll(reason = "extension reset", channel, installId = "") {
  const scoped = channel ? laneId(channel, installId) : "";
  for (const [id, entry] of pending) {
    // Scoped by LANE, not channel: one Chrome profile reloading is no reason to
    // fail a scan running in another profile, let alone a Shopee search.
    if (scoped && entry.lane !== scoped) continue;
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    pending.delete(id);
  }
  const keys = scoped ? [scoped] : [...lanes.keys()];
  for (const k of keys) { const l = lanes.get(k); if (l) l.outbox.length = 0; }
}
