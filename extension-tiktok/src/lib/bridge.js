// Bridge client for the TikTok extension: finds the local GenClip bridge, then
// keeps one long-poll open for commands on the `tiktok` channel.
//
// Deliberately a near-copy of extension/src/lib/bridge.js rather than a shared
// module: Chrome loads each extension from its own root, so there is nothing to
// share across them short of a build step, and a build step for two files of
// discovery code buys less than it costs. The one real difference is `CHANNEL`,
// which every call carries.

import { CHANNEL, DEFAULT_PORT, PORT_SCAN_SPAN, SERVICE } from "./protocol.js";

const HOST = "127.0.0.1";
const DISCOVERY_TIMEOUT_MS = 1500;

let basePort = 0;
// Who this Chrome profile is, on every message. The bridge keys its command queue
// on it: several profiles all poll `channel=tiktok`, and without an install id
// they would share one queue and take each other's commands.
let me = { installId: "", label: "" };

export function identify(installId, label) {
  me = { installId: String(installId || ""), label: String(label || "") };
}

export function baseUrl() {
  return basePort ? `http://${HOST}:${basePort}` : "";
}

async function probe(port, payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    const res = await fetch(`http://${HOST}:${port}/ext/hello`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const body = await res.json();
    // Guard against latching onto some unrelated dev server on the same port.
    return body?.service === SERVICE;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Locate the bridge. Re-checks the remembered port first, then scans the range.
 *
 * The scan is PARALLEL, for the same reason the main extension's is: a port held
 * by something that accepts the connection and then never answers burns the full
 * DISCOVERY_TIMEOUT_MS, and a few of those in a row put 20-30 seconds between
 * "extension installed" and "extension connected", which reads as broken.
 */
export async function connect(payload) {
  const withChannel = { ...payload, channel: CHANNEL, ...me };
  if (basePort && await probe(basePort, withChannel)) return basePort;

  const ports = [];
  for (let port = DEFAULT_PORT; port <= DEFAULT_PORT + PORT_SCAN_SPAN; port += 1) ports.push(port);
  const hits = await Promise.all(ports.map((port) => probe(port, withChannel)));

  const found = ports.find((_, i) => hits[i]);
  if (found) {
    basePort = found;
    await chrome.storage.local.set({ bridgePort: found });
    return found;
  }
  basePort = 0;
  return 0;
}

export async function restorePort() {
  const { bridgePort } = await chrome.storage.local.get("bridgePort");
  if (bridgePort) basePort = bridgePort;
  return basePort;
}

async function post(path, body) {
  if (!basePort) throw new Error("bridge not connected");
  const res = await fetch(`${baseUrl()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, channel: CHANNEL, ...me }),
  });
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
  return res.json();
}

/** Block until the bridge hands over a command, or resolve null when it times out. */
export async function pollCommand() {
  if (!basePort) throw new Error("bridge not connected");
  const res = await fetch(`${baseUrl()}/ext/poll?channel=${CHANNEL}&install=${encodeURIComponent(me.installId)}`);
  if (!res.ok) throw new Error(`poll -> HTTP ${res.status}`);
  const body = await res.json();
  return body.command || null;
}

export function sendResult(id, result) {
  return post("/ext/result", { id, ok: true, result });
}

export function sendError(id, error) {
  return post("/ext/result", { id, ok: false, error: String(error?.message || error) });
}

export function sendStatus(sites) {
  return post("/ext/status", { sites }).catch(() => {});
}

export function sendLog(msg, level = "info") {
  return post("/ext/log", { msg, level }).catch(() => {});
}
