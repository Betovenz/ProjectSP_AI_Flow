// MAIN-world Shopee fetch helper.
//
// Why this exists: Shopee's /api/v4 endpoints reject requests that don't look like
// they came from its own client. Running the fetch in the page context means the
// page's cookies, referer and any client-side header wiring apply. The ISOLATED-world
// driver (shopee.js) cannot do that, so it posts requests here and awaits a reply.
//
// This file only forwards requests — it does not decide what to fetch. Only messages
// carrying our own namespaced tag are honoured, and only Shopee URLs are fetched.

(function () {
  // Tear down any earlier version's listener outright, rather than just guarding
  // against re-registering the SAME version. Re-injection (chrome.scripting.
  // executeScript) lands in the SAME persistent page context, so an old listener
  // from a previous version never goes away on its own — a version-number guard
  // only stops the NEW code from double-installing, it doesn't remove the OLD
  // installation, so both would answer and whichever fires first wins (usually the
  // stale one). Confirmed as a real bug in flow-api.js's sibling — see its comment.
  if (typeof window.__bspShopeeApiOff === "function") window.__bspShopeeApiOff();

  const REQ = "__bsp_shopee_req";
  const RES = "__bsp_shopee_res";

  function allowed(url) {
    try {
      const u = new URL(url, location.origin);
      return /(^|\.)shopee\.co\.th$/.test(u.hostname) && u.pathname.startsWith("/api/");
    } catch {
      return false;
    }
  }

  async function onMessage(event) {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.tag !== REQ || typeof msg.url !== "string") return;

    const reply = (payload) => window.postMessage({ tag: RES, id: msg.id, ...payload }, location.origin);

    // A liveness probe: answer without issuing a request, so the driver can find out
    // whether this helper exists before committing to it as the transport.
    if (msg.probe) return reply({ ok: true, probe: true });

    if (!allowed(msg.url)) return reply({ ok: false, error: `blocked url: ${msg.url}` });

    // The v4 endpoints (search / pdp) want Shopee's own client headers. The v3
    // AFFILIATE endpoint does not — ref4/shopee-finder sends only these two, and
    // the extra v4 headers are not part of what the affiliate site itself sends.
    // Keeping them identical to the real page's request is the whole point of
    // running in MAIN world, so don't add anything it wouldn't send.
    const headers = msg.mode === "affiliate"
      ? { Accept: "application/json", "x-requested-with": "XMLHttpRequest" }
      : {
        accept: "application/json",
        "x-api-source": "pc",
        "x-requested-with": "XMLHttpRequest",
        "af-ac-enc-dat": "null",
        // NOTE: no `referer` here. It is a forbidden header — fetch() drops any
        // value we set, silently — so passing one only creates the illusion of
        // controlling it. Endpoints that care (get_ratings) are served by
        // actually navigating the tab to the product page first; see
        // fetchReviewsWithFallback in background.js.
      };

    try {
      const res = await fetch(msg.url, { method: "GET", credentials: "include", headers });

      // Shopee's anti-bot answers in three shapes, none of them an error status
      // you can read at a glance: a redirect to /verify/*, a bare 403, or a 200
      // carrying HTML. Treated as one condition so the caller can stop and say
      // "go verify" instead of retrying into a wall.
      const contentType = res.headers.get("content-type") || "";
      if ((res.redirected && /\/verify\/(traffic|captcha)/.test(res.url))
        || res.status === 403
        || (res.ok && !contentType.includes("json"))) {
        return reply({ ok: false, verify: true, error: "Shopee ขอให้ยืนยันตัวตน (verify/captcha)" });
      }

      const text = await res.text();
      if (!res.ok) return reply({ ok: false, error: `HTTP ${res.status}`, body: text.slice(0, 400) });
      try {
        reply({ ok: true, json: JSON.parse(text) });
      } catch {
        reply({ ok: false, verify: true, error: "Shopee ตอบกลับไม่ใช่ JSON (อาจถูกขอ login/captcha)", body: text.slice(0, 400) });
      }
    } catch (err) {
      reply({ ok: false, error: String(err?.message || err) });
    }
  }
  // ── affiliate offer detail, CAPTURED rather than requested ────────────────
  //
  // There is no by-item-id endpoint in the affiliate API. The only route the refs
  // document, api/v3/offer/product/list, is a KEYWORD browse — useless for "what
  // is the rate on this exact item", which is what a scraped product needs.
  //
  // ref5/Shop Tool solves it by not asking at all: it opens
  // https://affiliate.shopee.co.th/offer/product_offer/<itemid>, lets the PAGE
  // fetch its own detail, and reads the response off the wire
  // (affiliate-intercept.min.js hooks XHR.prototype.send for any URL containing
  // "api/v3/offer/product"). Capturing beats constructing: the page's request
  // carries whatever query shape and signing Shopee expects today, and it keeps
  // working when that changes. The cost is one page load per item.
  //
  // Both XHR and fetch are hooked. Shop Tool hooks only XHR, which matches the
  // page as written today — but if it ever switches transport the capture would
  // return nothing, and "no commission" reads exactly like "not in the catalogue".
  const captured = new Map();                          // itemid -> payload
  const DETAIL_RE = /api\/v3\/offer\/product(?!\/list)/;

  function offerIdFrom(url, payload) {
    const m = String(url).match(/(?:item_?id=|product_offer\/)(\d+)/i);
    if (m) return m[1];
    const d = payload?.data || {};
    return String(d.item_id || d.itemid || d.batch_item_for_item_card_full?.itemid || "");
  }

  function capture(url, payload) {
    if (!DETAIL_RE.test(String(url))) return;
    const id = offerIdFrom(url, payload);
    if (!id) return;
    captured.set(id, payload);
    // One tab can be reused for a long run; keep the buffer bounded.
    if (captured.size > 40) captured.delete(captured.keys().next().value);
  }

  const openOrig = XMLHttpRequest.prototype.open;
  const sendOrig = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__bspUrl = url;
    return openOrig.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    if (DETAIL_RE.test(String(this.__bspUrl || ""))) {
      this.addEventListener("readystatechange", () => {
        if (this.readyState !== 4 || this.status !== 200) return;
        try {
          const body = (this.responseType === "" || this.responseType === "text")
            ? JSON.parse(this.responseText)
            : this.response;
          capture(this.__bspUrl, body);
        } catch { /* not JSON — not ours */ }
      });
    }
    return sendOrig.apply(this, args);
  };

  const fetchOrig = window.fetch;
  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const res = await fetchOrig.call(this, input, init);
    // The page still has to read the body, so work off a clone.
    if (DETAIL_RE.test(String(url))) {
      res.clone().json().then((body) => capture(url, body)).catch(() => { /* not JSON */ });
    }
    return res;
  };

  /** The ISOLATED driver asks for a captured payload by id; answered from the
   *  buffer, because the page usually finishes before anyone asks. */
  function onOfferAsk(event) {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.tag !== "__bsp_offer_ask") return;
    const id = String(msg.itemid || "");
    window.postMessage({
      tag: "__bsp_offer_res",
      id: msg.id,
      found: captured.has(id),
      payload: captured.get(id) || null,
      seen: [...captured.keys()],
    }, location.origin);
  }

  window.addEventListener("message", onMessage);
  window.addEventListener("message", onOfferAsk);
  window.__bspShopeeApiOff = () => {
    window.removeEventListener("message", onMessage);
    window.removeEventListener("message", onOfferAsk);
    XMLHttpRequest.prototype.open = openOrig;
    XMLHttpRequest.prototype.send = sendOrig;
    window.fetch = fetchOrig;
  };
})();
