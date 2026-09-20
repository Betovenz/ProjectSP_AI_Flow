// GenClip TikTok extension — service worker.
//
// The TikTok work itself lives in lib/tiktok-core.js, which the MAIN extension
// carries an identical copy of. This file is only the transport: discover the
// bridge, hold a long-poll on the `tiktok` channel, hand each command to the core
// and send the result back.
//
// This build exists for a Chrome profile that only ever posts to TikTok and has no
// business holding Shopee or Google permissions. A profile that does both should
// install the MAIN extension instead — never both, because the account page
// identifies a Chrome profile by its extension's installId and two extensions in
// one profile would report as two profiles.
//
// Transport differs from ref8 (WebSocket on a fixed port); everything else about
// the TikTok side is ported from it. See README.md for the comparison.

import { ACTION, CHANNEL } from "./lib/protocol.js";
import * as bridge from "./lib/bridge.js";
import * as tiktok from "./lib/tiktok-core.js";

const VERSION = chrome.runtime.getManifest().version;

// ── popup + progress relay ──────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.tag === "genclip.tiktok.progress") {
    if (msg.message) bridge.sendLog(msg.message);
    return undefined;
  }

  if (msg?.genclip === "popup.state") {
    (async () => {
      const url = bridge.baseUrl();
      // The account read is a live request, not a cached flag: a session that
      // expired an hour ago still leaves a tab open, and "TikTok tab: yes" next to
      // a showcase pull that 401s is exactly the confusing pair to avoid.
      // `allowOpen` stays false here: the popup is opened casually and often, and
      // conjuring a tab every time someone glances at the icon is worse than
      // showing the last known account with a cached marker.
      const acct = url ? await tiktok.readAccount() : { signedIn: false };
      const who = await tiktok.identity();
      sendResponse({
        version: VERSION,
        connected: Boolean(url),
        bridgePort: url ? Number(url.split(":").pop()) : 0,
        profile: who.label,
        tabs: (await tiktok.listTabs()).length,
        // The cookie decides, not the page read — a profile can be signed in with
        // no tab anywhere, which is now the normal case.
        signedIn: await tiktok.signedIn(),
        account: acct.name || "",
        cached: Boolean(acct.cached),
      });
    })();
    return true;
  }

  if (msg?.genclip === "popup.reconnect") {
    hello().then(() => loop()).finally(() => sendResponse({ ok: true }));
    return true;
  }
  return undefined;
});

// NO WORK TAB. An earlier build parked https://shop.tiktok.com/ here on install
// and reopened it every 30s, on the theory that the account scan needed a loaded
// page to have a session. It does not: cookies are Chrome's, not the tab's, and
// the one moment this extension wants to READ the page it opens its own throwaway
// tiktok.com tab and closes it again (tiktok-core.js `tiktokReadTab`) — which is
// what ref8's `openTemporarySite` does. All the parked tab ever achieved was a
// tab the operator did not ask for and could not get rid of.

// ── connection loop ─────────────────────────────────────────────────────────
let looping = false;

async function hello() {
  const who = await tiktok.identity();
  bridge.identify(who.installId, who.label);
  return bridge.connect({
    v: 1, service: "genclip", type: "ext.hello", id: "",
    version: VERSION, channel: CHANNEL,
    sites: { tiktok: { ok: await tiktok.signedIn() } },
  });
}

async function loop() {
  if (looping) return;
  looping = true;
  try {
    for (;;) {
      if (!bridge.baseUrl() && !(await hello())) {
        // No bridge yet. The alarm re-enters this loop; burning a tight retry here
        // would just keep the service worker awake for nothing.
        return;
      }
      let command;
      try {
        command = await bridge.pollCommand();
      } catch {
        await hello();
        return;                                          // alarm will re-enter
      }
      if (!command) continue;

      try {
        const result = await tiktok.execute(command, ACTION, VERSION);
        // A rename changes this profile's identity, so the transport has to learn
        // the new label before the next message carries the old one.
        if (result?.installId && result?.label) bridge.identify(result.installId, result.label);
        await bridge.sendResult(command.id, result);
      } catch (e) {
        await bridge.sendError(command.id, e);
      }
    }
  } finally {
    looping = false;
  }
}

// MV3 stops the worker after ~30s idle. The alarm is what brings it back — the
// long-poll alone cannot, because a worker that has been terminated is not waiting
// on anything.
chrome.alarms.create("genclip-tiktok-poll", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== "genclip-tiktok-poll") return;
  loop();
});
chrome.runtime.onStartup.addListener(() => loop());
chrome.runtime.onInstalled.addListener(() => loop());

bridge.restorePort().then(loop);
