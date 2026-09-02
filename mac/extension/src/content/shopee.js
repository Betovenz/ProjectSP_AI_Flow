// ISOLATED-world Shopee driver. Receives commands from the service worker, asks the
// MAIN-world helper (shopee-api.js) to do the actual fetch, and returns raw payloads.
//
// Endpoints are the ones ref5/Shop Tool (ref/FindAff) uses against the same site:
//   /api/v4/search/search_items    keyword search
//   /api/v4/pdp/get_pc             product detail page
//   /api/v3/offer/product/list     affiliate commission — MUST run in a tab on
//                                  affiliate.shopee.co.th (same-origin, see offer())
// Parsing/scoring is deliberately left to the bridge — this file stays a thin,
// auditable transport so a Shopee response-shape change is fixed in one place.

(function () {
  // Tear down any earlier version's listeners outright. Re-injection lands in the
  // SAME persistent page context, so an old listener from a previous version never
  // goes away on its own — a version-number guard only stops the NEW code from
  // double-installing, it doesn't remove the OLD installation, and whichever
  // listener answers first wins (usually the stale one). Two listener types here
  // (window message relay + the chrome.runtime interface), both need replacing.
  if (typeof window.__bspShopeeDriverOff === "function") window.__bspShopeeDriverOff();

  const REQ = "__bsp_shopee_req";
  const RES = "__bsp_shopee_res";
  // Search/PDP only work against the www origin — a relative fetch from
  // affiliate.shopee.co.th would hit the wrong host and 404.
  const API_ORIGIN = "https://shopee.co.th";
  const pending = new Map();
  let seq = 0;

  // Every API round trip is recorded and returned with the result, so the web UI's
  // log shows the real URL, HTTP outcome and item count instead of a bare failure.
  let trace = [];
  const note = (entry) => { trace.push({ ts: Date.now(), ...entry }); };

  function onWindowMessage(event) {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.tag !== RES || !pending.has(msg.id)) return;
    const { resolve, timer } = pending.get(msg.id);
    clearTimeout(timer);
    pending.delete(msg.id);
    resolve(msg);
  }
  window.addEventListener("message", onWindowMessage);

  // Is the MAIN-world helper present in this frame? Probed once, then cached for the
  // session. `null` = not probed yet.
  let helperAlive = null;

  function probeHelper(timeoutMs = 1500) {
    if (helperAlive !== null) return Promise.resolve(helperAlive);
    seq += 1;
    const id = `probe_${Date.now()}_${seq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { pending.delete(id); resolve(false); }, timeoutMs);
      pending.set(id, { resolve: () => resolve(true), timer });
      window.postMessage({ tag: REQ, id, url: `${API_ORIGIN}/api/v4/pdp/get_pc?probe=1`, probe: true }, location.origin);
    }).then((alive) => {
      helperAlive = alive;
      note({ url: "(probe MAIN-world helper)", ok: alive, info: alive ? "helper พร้อม" : "helper ไม่มี — ใช้ fetch ตรงแทน" });
      return alive;
    });
  }

  /** Ask the MAIN-world helper to fetch. Resolves the helper's reply envelope. */
  function viaHelper(url, timeoutMs, mode = "") {
    seq += 1;
    const id = `${Date.now()}_${seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("MAIN-world helper ไม่ตอบ"));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      window.postMessage({ tag: REQ, id, url, mode }, location.origin);
    });
  }

  /** Fetch straight from the content script. Same origin as the page, so cookies ride
   *  along; it just cannot benefit from any page-level request wiring the way the
   *  MAIN-world helper can. Used when the helper is absent (tab predates the
   *  extension) so a stale tab degrades instead of failing outright. */
  async function viaDirect(url) {
    try {
      const res = await fetch(url, {
        method: "GET",
        credentials: "include",
        headers: {
          accept: "application/json",
          "x-api-source": "pc",
          "x-requested-with": "XMLHttpRequest",
          "af-ac-enc-dat": "null",
        },
      });
      const text = await res.text();
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, body: text.slice(0, 400) };
      try {
        return { ok: true, json: JSON.parse(text) };
      } catch {
        return { ok: false, error: "Shopee ตอบกลับไม่ใช่ JSON (อาจถูกขอ login/captcha)", body: text.slice(0, 400) };
      }
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  /**
   * One GET, MAIN-world helper first with a direct fetch as the fallback.
   *
   * There is deliberately no referer option. Referer is a forbidden header —
   * fetch() drops whatever you set — so an endpoint that varies by referer
   * (get_ratings) is served by NAVIGATING the tab to the right page first, which
   * background.js's fetchReviewsWithFallback does.
   */
  async function apiGet(path, { timeoutMs = 20_000 } = {}) {
    const url = path.startsWith("http") ? path : API_ORIGIN + path;
    const startedAt = Date.now();
    const useHelper = await probeHelper();

    let msg;
    let via = useHelper ? "helper" : "direct";
    if (useHelper) {
      try {
        msg = await viaHelper(url, timeoutMs);
      } catch {
        // Helper answered the probe but not this call — fall through rather than fail.
        helperAlive = false;
        via = "direct (helper ค้าง)";
        msg = await viaDirect(url);
      }
    } else {
      msg = await viaDirect(url);
    }

    const ms = Date.now() - startedAt;
    if (!msg.ok) {
      note({ url, ok: false, error: msg.error, body: msg.body || "", ms, info: `via ${via}` });
      throw new Error(`${msg.error}${msg.body ? ` — ${msg.body}` : ""} [via ${via}]`);
    }
    note({ url, ok: true, ms, info: `via ${via}` });
    return msg.json;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ------------------------------------------------------------------ search
  // Shopee caps a search page at 60 items; anything larger is paged here.
  async function search({ keyword, limit = 60, newest = 0, minPrice = 0, maxPrice = 0 }) {
    const items = [];
    const pageSize = 60;
    let offset = Number(newest) || 0;

    while (items.length < limit) {
      const params = new URLSearchParams({
        by: "relevancy",
        keyword,
        limit: String(Math.min(pageSize, limit - items.length)),
        newest: String(offset),
        order: "desc",
        page_type: "search",
        scenario: "PAGE_GLOBAL_SEARCH",
        version: "2",
      });
      if (minPrice > 0) params.set("price_min", String(Math.round(minPrice * 100000)));
      if (maxPrice > 0) params.set("price_max", String(Math.round(maxPrice * 100000)));

      const json = await apiGet(`/api/v4/search/search_items?${params}`);
      const batch = Array.isArray(json?.items) ? json.items : [];
      note({ url: `(page offset ${offset})`, ok: true, info: `ได้ ${batch.length} รายการ` });
      items.push(...batch);
      if (batch.length < pageSize) break;   // last page
      offset += pageSize;
      await sleep(600);                     // be a normal-looking client
    }
    return { items: items.slice(0, limit), keyword };
  }

  // ------------------------------------------------------------------ product
  async function product({ shopid, itemid }) {
    if (!shopid || !itemid) throw new Error("ต้องมี shopid และ itemid");
    const json = await apiGet(`/api/v4/pdp/get_pc?item_id=${itemid}&shop_id=${shopid}&detail_level=0`);

    const data = json?.data;
    if (!data) throw new Error(json?.error_msg || "Shopee ไม่ได้คืนข้อมูลสินค้า");
    const item = data.item || data;

    // The image gallery is a SIBLING of `item`, not nested inside it — confirmed
    // against ref5/Shop Tool's own PDP parser: `data.product_images.images`. A variation's own
    // photos live separately at `item.tier_variations[0].images`; used only if the
    // main gallery is somehow empty.
    const galleryImages = data.product_images?.images
      || item.tier_variations?.[0]?.images
      || [];

    // The PDP payload nests differently from search results, so flatten the fields
    // the bridge expects (it re-uses normaliseItem on whatever shape arrives).
    return {
      itemid: String(item.item_id ?? itemid),
      shopid: String(item.shop_id ?? shopid),
      name: item.title ?? item.name ?? "",
      description: item.description ?? "",
      brand: item.brand ?? item.brand_name ?? "",
      images: Array.isArray(galleryImages) ? galleryImages : [],
      image: Array.isArray(galleryImages) ? galleryImages[0] : "",
      price: item.price ?? item.price_min,
      price_before_discount: item.price_before_discount ?? 0,
      historical_sold: item.historical_sold ?? item.sold ?? 0,
      sold: item.sold ?? 0,
      stock: item.stock ?? 0,
      item_rating: item.item_rating ?? {},
      liked_count: item.liked_count ?? 0,
      shop_name: data.shop_detailed?.name ?? item.shop_name ?? "",
      shop_location: item.shop_location ?? "",
      shopee_verified: Boolean(data.shop_detailed?.is_official_shop),
      is_preferred_plus_seller: Boolean(data.shop_detailed?.is_preferred_plus_seller),
      categories: item.categories ?? [],
      variations: (item.tier_variations ?? []).flatMap((tier) => tier?.options ?? []),
    };
  }

  // ------------------------------------------------------------------ commission
  // The affiliate offer list. Everything below is ground truth from ref4
  // (ref/shopee-finder), which does exactly this and nothing else.
  //
  // MAIN WORLD IS NOT OPTIONAL HERE. A fetch issued from an ISOLATED content
  // script is labelled as coming from an extension — Chrome sends
  // `Sec-Fetch-Site: cross-site` and Shopee answers 403. Run it in the page
  // context and the request is byte-for-byte what the affiliate site sends
  // itself, and it succeeds. So this path refuses the direct/ISOLATED fallback
  // that search and PDP are happy to use.
  //
  // Getting here took three wrong turns, all the same mistake in different
  // clothes — the request must be indistinguishable from the page own:
  //   1. fetched shopee.co.th (route only exists on the affiliate host)
  //   2. fetched from the service worker (cross-site, so no SameSite cookie)
  //   3. fetched from ISOLATED world on the right host (403, per above)
  const OFFER_PAGE = 20;

  /**
   * One offer row -> a product, with everything on it.
   *
   * Field-for-field from ref4/shopee-finder's mapItem() (src/content.js) — the
   * offer row already carries name, image, price, monthly sales, rating AND the
   * commission, which is the whole reason this endpoint is worth searching
   * directly rather than searching www and trying to match a second browse
   * against it.
   */
  function mapOfferRow(row) {
    const n = row?.batch_item_for_item_card_full || {};
    const seller = parseFloat(row?.seller_commission_rate) || 0;
    const base = parseFloat(row?.default_commission_rate) || 0;
    const link = String(row?.product_link || "");
    const m = link.match(/\/product\/(\d+)\/(\d+)/);
    const itemid = String(n.itemid || (m && m[2]) || "");
    const shopid = String((m && m[1]) || n.shopid || "");
    if (!itemid || !shopid) return null;
    return {
      itemid,
      shopid,
      name: n.name || "",
      // The offer list gives a bare file hash, not a URL.
      image: n.image ? `https://cf.shopee.co.th/file/${n.image}` : "",
      price: (parseFloat(n.price) || 0) / 1e5,
      monthlySold: n.sold || 0,
      historicalSold: n.historical_sold || 0,
      shopName: n.shop_name || "",
      rating: n.item_rating?.rating_star ? Number(n.item_rating.rating_star.toFixed(1)) : 0,
      commissionRate: seller,
      hasExtraComm: seller > base,
      isFreeSample: Boolean(row?.is_free_sample),
      isOfficialShop: Boolean(n.shopee_verified || n.is_official_shop),
      link: link || `https://shopee.co.th/product/${shopid}/${itemid}`,
    };
  }

  // sort_type, from ref4's own picker: 1 relevance · 2 best selling · 3 price ·
  // 5 commission %. Searching for a commission floor and sorting by anything but
  // commission is throwing away the first pages.
  async function offer({ keyword = "", limit = 60, sort = "2" } = {}) {
    const kw = String(keyword).trim();
    if (!kw) return { rates: [], scanned: 0 };
    if (!location.hostname.startsWith("affiliate.")) {
      throw new Error(`ต้องยิงจากแท็บ affiliate.shopee.co.th (ตอนนี้อยู่ที่ ${location.hostname})`);
    }
    if (!(await probeHelper())) {
      throw new Error("MAIN-world helper ไม่พร้อม — reload แท็บ affiliate.shopee.co.th แล้วลองใหม่ (ยิงจาก ISOLATED world จะโดน 403)");
    }

    const rates = [];
    const items = [];
    let scanned = 0;
    let verified = false;
    const cap = Math.min(Number(limit) || 60, 200);

    for (let offset = 0; offset < cap; offset += OFFER_PAGE) {
      const params = new URLSearchParams({
        keyword: kw,
        sort_type: String(sort || "2"),
        client_type: "1",
        list_type: "0",
        page_offset: String(offset),
        page_limit: String(OFFER_PAGE),
      });
      const url = `${location.origin}/api/v3/offer/product/list?${params}`;
      const startedAt = Date.now();
      const msg = await viaHelper(url, 20_000, "affiliate");
      const ms = Date.now() - startedAt;

      if (!msg.ok) {
        note({ url, ok: false, error: msg.error, ms, info: "via helper (affiliate)" });
        // Anti-bot is not a retryable error — keep whatever pages already
        // succeeded and stop, so the operator gets partial data plus a reason
        // instead of a hammered endpoint.
        if (msg.verify) { verified = true; break; }
        throw new Error(msg.error);
      }
      note({ url, ok: true, ms, info: "via helper (affiliate)" });

      const list = msg.json?.data?.list || [];
      if (!list.length) break;
      for (const row of list) {
        const card = row?.batch_item_for_item_card_full || {};
        // shopid is not reliably on the card — ref4 pulls it out of product_link.
        const m = String(row?.product_link || "").match(/\/product\/(\d+)\/(\d+)/);
        const itemid = String(card.itemid || (m && m[2]) || "");
        if (!itemid) continue;
        const seller = parseFloat(row?.seller_commission_rate) || 0;   // "7%" -> 7
        const base = parseFloat(row?.default_commission_rate) || 0;
        rates.push({
          shopid: String((m && m[1]) || card.shopid || ""),
          itemid,
          rate: seller,
          // Extra commission on THIS endpoint means the seller pays above the
          // category default — a different measure from the label id carried on
          // a search card, so it is reported separately.
          hasExtra: seller > base,
          freeSample: Boolean(row?.is_free_sample),
        });
        const mapped = mapOfferRow(row);
        if (mapped) items.push(mapped);
      }
      scanned += list.length;
      if (list.length < OFFER_PAGE) break;
      // Jitter, not a fixed gap — ref4 does the same. Paging fast and evenly is
      // what trips the verify page in the first place.
      await sleep(700 + Math.floor(Math.random() * 500));
    }
    // `items` is the real product list; `rates` stays for the older matching
    // path, which is now only used to enrich a www search that already has rows.
    return { items, rates, scanned, verified };
  }

  // ------------------------------------------------------------------ reviews
  // Buyer review videos, straight from the product's comment list. Parameters and
  // the video-field fallback chain are ground truth from ref4 (ref/shopee-finder
  // src/background.js getRatingsInTab) — Shopee has moved these clips between four
  // different field names over time and old reviews keep the old shape, so all
  // four are still read.
  //
  // Paged, unlike ref4's single 50-rating call: most reviews carry no video at
  // all, so "50 ratings" and "20 videos" are unrelated numbers. Asking for 20
  // videos has to keep turning pages until it has them or the reviews run out.
  const RATING_PAGE = 50;
  /**
   * One product's affiliate detail, read off the page rather than requested.
   *
   * The background has already navigated this tab to
   * /offer/product_offer/<itemid>; the page fetches its own detail on load and
   * the MAIN-world helper buffers it (see shopee-api.js). All this does is wait
   * for that buffer to hold the id we came for.
   *
   * Polled rather than pushed because the capture can land BEFORE this handler is
   * even called — the page is often finished by the time the background finishes
   * waiting for "complete" — so a listener alone would sit there missing an answer
   * that already arrived.
   */
  async function offerItem({ itemid, timeoutMs = 20_000 }) {
    const id = String(itemid || "");
    if (!id) throw new Error("ต้องมี itemid");
    if (!location.hostname.startsWith("affiliate.")) {
      throw new Error(`ต้องอ่านจากแท็บ affiliate.shopee.co.th (ตอนนี้อยู่ที่ ${location.hostname})`);
    }
    if (!(await probeHelper())) {
      throw new Error("MAIN-world helper ไม่พร้อม — reload แท็บ affiliate.shopee.co.th แล้วลองใหม่");
    }

    const askOnce = () => new Promise((resolve) => {
      const askId = `ask_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const onRes = (ev) => {
        if (ev.source !== window) return;
        const m = ev.data;
        if (!m || m.tag !== "__bsp_offer_res" || m.id !== askId) return;
        window.removeEventListener("message", onRes);
        resolve(m);
      };
      window.addEventListener("message", onRes);
      window.postMessage({ tag: "__bsp_offer_ask", id: askId, itemid: id }, location.origin);
      setTimeout(() => { window.removeEventListener("message", onRes); resolve(null); }, 2000);
    });

    const startedAt = Date.now();
    let seen = [];
    while (Date.now() - startedAt < timeoutMs) {
      const res = await askOnce();
      if (res?.found) {
        note({ url: `${location.origin}/offer/product_offer/${id}`, ok: true, ms: Date.now() - startedAt, info: "captured from page" });
        return { itemid: id, payload: res.payload };
      }
      seen = res?.seen || seen;
      // A verify page swaps the whole document out, so there is nothing to capture
      // and no point waiting the full timeout for it.
      if (/\/verify\/(captcha|traffic)/.test(location.pathname)) {
        return { itemid: id, payload: null, verified: true };
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    note({ url: `${location.origin}/offer/product_offer/${id}`, ok: false, ms: Date.now() - startedAt, error: "no detail call captured" });
    return { itemid: id, payload: null, seen };
  }

  const RATING_MAX_PAGES = 6;   // 300 reviews deep; past that a product simply has no clips

  function videoUrlsIn(rating) {
    const lists = [rating?.videos, rating?.video_info_list, rating?.media?.videos, rating?.buyer_videos];
    const out = [];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const v of list) {
        let url = typeof v === "string" ? v : (v?.url || v?.video_url || v?.path || v?.play_url || "");
        if (!url) continue;
        // Shopee returns protocol-relative URLs in some of these shapes.
        if (url.startsWith("//")) url = `https:${url}`;
        out.push({ url, cover: v?.cover || v?.thumb_url || v?.image || "", duration: Number(v?.duration) || 0 });
      }
    }
    return out;
  }

  async function reviews({ shopid, itemid, limit = 6 }) {
    if (!shopid || !itemid) throw new Error("ต้องมี shopid และ itemid");
    // 20 is the UI's ceiling; each video is a download plus an ffmpeg segment, so
    // this stays a real cap rather than "as many as exist".
    const want = Math.max(1, Math.min(Number(limit) || 6, 20));

    const videos = [];
    const seen = new Set();
    let scannedRatings = 0;
    let withVideo = 0;

    for (let page = 0; page < RATING_MAX_PAGES && videos.length < want; page += 1) {
      const params = new URLSearchParams({
        filter: "0", flag: "1", limit: String(RATING_PAGE), offset: String(page * RATING_PAGE),
        type: "0", exclude_filter: "1", filter_size: "0", fold_filter: "0",
        relevant_reviews: "false", request_source: "2",
        tag_filter: "", variation_filters: "",
        shopid: String(shopid), itemid: String(itemid),
      });
      const json = await apiGet(`/api/v2/item/get_ratings?${params}`);
      if (json?.error) throw new Error(json.errmsg || `Shopee error ${json.error}`);

      const ratings = json?.data?.ratings || json?.data?.items || [];
      scannedRatings += ratings.length;
      for (const r of ratings) {
        const found = videoUrlsIn(r);
        if (!found.length) continue;
        withVideo += 1;
        for (const v of found) {
          if (seen.has(v.url)) continue;
          seen.add(v.url);
          videos.push({
            ...v,
            ratingId: String(r?.cmtid ?? r?.rating_id ?? ""),
            stars: Number(r?.rating_star) || 0,
            // ref3 puts 5-star comment text on screen as the caption, so it is
            // carried through rather than thrown away here.
            comment: String(r?.comment || "").trim().slice(0, 300),
            author: String(r?.author_username || "").trim(),
          });
          if (videos.length >= want) break;
        }
        if (videos.length >= want) break;
      }
      note({ url: `(ratings page ${page})`, ok: true, info: `รีวิว ${ratings.length} · มีวิดีโอรวม ${videos.length}` });
      if (ratings.length < RATING_PAGE) break;   // last page
      await sleep(700 + Math.floor(Math.random() * 500));
    }

    // `want` vs `videos.length` is the honest answer to "I asked for 20 and got 3":
    // the bridge reports both rather than quietly succeeding with fewer.
    return { videos, requested: want, scannedRatings, ratingsWithVideo: withVideo };
  }

  const HANDLERS = {
    "shopee.search": search,
    "shopee.product": product,
    "shopee.offer": offer,
    "shopee.offerItem": offerItem,
    "shopee.reviews": reviews,
  };

  function onRuntimeMessage(msg, _sender, respond) {
    const handler = HANDLERS[msg?.bsp];
    if (!handler) return false;
    trace = [];
    const origin = location.origin;
    handler(msg.data || {})
      .then((result) => respond({ ...result, __trace: trace, __origin: origin }))
      .catch((err) => respond({ __error: String(err?.message || err), __trace: trace, __origin: origin }));
    return true;   // async response
  }
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  window.__bspShopeeDriverOff = () => {
    window.removeEventListener("message", onWindowMessage);
    chrome.runtime.onMessage.removeListener(onRuntimeMessage);
  };
})();
