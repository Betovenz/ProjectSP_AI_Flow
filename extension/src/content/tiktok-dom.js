// The `TB` helpers that content/tiktok.js is written against.
//
// Lifted VERBATIM from ref8/TikTok Manager Pro (`ai_studio_extension/src/content/dom.js`),
// trimmed to the twelve functions the TikTok script actually uses. Verbatim on
// purpose: tiktok.js is ported from ref8 line for line, and a helper that behaves
// even slightly differently — a click that dispatches one event instead of one, a
// visibility test that counts a zero-height node — would change the behaviour of
// every step above it without changing a single line there.
//
// The pieces ref8's dom.js carries for Grok and Google Labs are not here; nothing
// in the TikTok path calls them.
//
// MIRRORED into extension/src/content/tiktok-dom.js — see tools/check-mirrors.mjs.

(function () {
  if (window.TB) return;                       // injected once per frame

  const TB = {
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),

    /** Wait until `selector` matches, or throw after `timeout` ms. */
    async waitFor(selector, { timeout = 30000, root = document, visible = true } = {}) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const el = root.querySelector(selector);
        if (el && (!visible || TB.isVisible(el))) return el;
        await TB.sleep(200);
      }
      throw new Error(`timeout waiting for: ${selector}`);
    },

    async waitForAny(selectors, opts = {}) {
      const deadline = Date.now() + (opts.timeout ?? 30000);
      while (Date.now() < deadline) {
        for (const s of selectors) {
          const el = document.querySelector(s);
          if (el && TB.isVisible(el)) return el;
        }
        await TB.sleep(200);
      }
      throw new Error(`timeout waiting for any: ${selectors.join(", ")}`);
    },

    isVisible(el) {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    },

    type(el, text) {
      el.focus();
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },

    typeContentEditable(el, text) {
      el.focus();
      // execCommand keeps the framework's selection/state consistent.
      document.execCommand("selectAll", false, null);
      try {
        document.execCommand("insertText", false, text);
      } catch (_) {
        /* fall through to the textContent fallback below */
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true }));
      const probe = text.slice(0, Math.min(12, text.length));
      if ((el.innerText || el.textContent || "").includes(probe)) return true;
      // execCommand was ignored — set the text directly as a last resort.
      el.textContent = text;
      el.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: text, bubbles: true }));
      return (el.innerText || el.textContent || "").includes(probe);
    },

    click(el) {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
    },

    findButton(re, exclude = null) {
      const btns = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')];
      return (
        btns.find((b) => {
          if (b.disabled || b.getAttribute("aria-disabled") === "true") return false;
          if (!TB.isVisible(b)) return false;
          const label = `${b.innerText || b.textContent || ""} ${
            b.getAttribute("aria-label") || ""
          } ${b.title || ""} ${b.value || ""}`;
          if (exclude && exclude.test(label)) return false;
          return re.test(label);
        }) || null
      );
    },

    setFileInput(input, file) {
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    },

    async fetchAsFile(url, filename) {
      const toFile = (blob) =>
        new File([blob], filename, { type: blob.type || "application/octet-stream" });

      if (url.startsWith("data:") || url.startsWith("blob:")) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`media fetch failed: ${res.status}`);
        return toFile(await res.blob());
      }
      // Try a direct fetch first (same-origin / CORS-enabled hosts).
      try {
        const res = await fetch(url, { credentials: "include" });
        if (res.ok) return toFile(await res.blob());
      } catch (_) {
        /* CORS or network error — fall back to the background fetch below */
      }
      // Cross-origin: relay through the background service worker. GenClip serves
      // finished clips off its own bridge, so this path is what a media URL from
      // 127.0.0.1 actually takes from inside a tiktok.com page.
      const resp = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ __tb: true, type: "fetchMedia", url }, (r) => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          resolve(r);
        });
      });
      if (!resp || !resp.ok) throw new Error(resp?.error || "background media fetch failed");
      return new File([TB._b64ToBytes(resp.base64)], filename, {
        type: resp.type || "application/octet-stream",
      });
    },

    _b64ToBytes(b64) {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    },

    /** Progress, relayed to the bridge's log by the service worker. ref8 also drew
     *  an on-page HUD here; GenClip does not paint over the operator's TikTok tab,
     *  and every `TB.hud` use in tiktok.js is already guarded. */
    report(jobId, stage, message, progress) {
      try {
        chrome.runtime.sendMessage({ tag: "genclip.tiktok.progress", jobId, stage, message, progress });
      } catch (_) {
        /* the worker can be asleep; progress is not worth failing a job over */
      }
    },
  };

  window.TB = TB;
}());
