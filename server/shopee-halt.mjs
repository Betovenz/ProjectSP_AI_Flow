// The Shopee captcha wall, as one piece of state the whole app shares.
//
// Every path that talks to Shopee can hit it — the clip runner mid-pull,
// autosearch mid-keyword, the commission lookup mid-product — and ref4's rule for
// all three is the same: STOP. The next request meets the same wall, and hammering
// a verify page is how an account gets banned. So the halt cannot belong to
// whichever module noticed it first; a halt raised by autosearch has to stop the
// clip runner too, and one button has to clear all of it.
//
// Deliberately in memory rather than in the store: a captcha is a property of the
// browser session, not of the project. Restarting the bridge does not clear the
// wall, but neither should a stale flag outlive the session that hit it — and the
// first request after a restart will re-raise it in a second if it is still there.

let halted = false;
let reason = "";
let where = "";
let at = 0;
const listeners = new Set();

/** Anything Shopee says when it wants a human, in any of the shapes we see it. */
export function isVerify(message) {
  return /verify|captcha|ยืนยันตัวตน|903099/i.test(String(message || ""));
}

export function haltState() {
  return { halted, reason, where, at };
}

/**
 * Raise the wall. Idempotent — the FIRST reason wins, because it names the
 * request that actually tripped it; later failures are just the same wall being
 * met again by whatever else was in flight.
 */
export function raiseHalt(newReason, newWhere = "") {
  if (halted) return false;
  halted = true;
  reason = String(newReason || "Shopee ขอให้ยืนยันตัวตน");
  where = String(newWhere || "");
  at = Date.now();
  for (const fn of listeners) { try { fn(haltState()); } catch { /* a listener must not block the halt */ } }
  return true;
}

export function clearHalt() {
  if (!halted) return false;
  halted = false;
  reason = "";
  where = "";
  at = 0;
  for (const fn of listeners) { try { fn(haltState()); } catch { /* as above */ } }
  return true;
}

export function isHalted() {
  return halted;
}

/** Called on every raise and clear — the bridge pushes state from here. */
export function onHaltChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
