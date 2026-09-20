// Popup: a read-only view of the link state plus a manual reconnect. All the real
// work lives in the service worker; this only asks it what it knows.

const $ = (id) => document.getElementById(id);

function paint(state) {
  const connected = Boolean(state.connected && state.bridgePort);
  $("dot").className = `dot ${connected ? "on" : "off"}`;
  $("ver").textContent = `v${state.version || "?"}`;
  $("bridge").textContent = connected
    ? `เชื่อมต่อ bridge ที่ 127.0.0.1:${state.bridgePort}`
    : "ยังไม่พบ bridge — เปิดเว็บ GenClip ก่อน";

  // Both rows read the login, not the tab count: no tab is parked any more, so
  // "0 แท็บ" would show red on a browser that is signed in and working fine.
  $("tiktokDot").className = `dot small ${state.signedIn ? "on" : "off"}`;
  $("tiktokInfo").textContent = state.signedIn
    ? "ล็อกอินแล้ว"
    : "ยังไม่ได้ล็อกอิน — ล็อกอินที่ tiktok.com";

  // Which account, when the extension has managed to read one. `cached` is shown
  // rather than hidden: a name read twenty minutes ago is worth seeing and worth
  // not trusting, and those are different things.
  $("shopDot").className = `dot small ${state.account ? "on" : "off"}`;
  $("shopInfo").textContent = state.account
    ? `${state.account}${state.cached ? " (ค่าล่าสุด)" : ""}`
    : (state.signedIn ? "ยังไม่ได้อ่านชื่อบัญชี — กดสแกนในแอป" : "—");

  $("open").disabled = !connected;
  $("open").dataset.port = state.bridgePort || "";
}

function refresh() {
  chrome.runtime.sendMessage({ genclip: "popup.state" }, (state) => {
    if (state) paint(state);
  });
}

$("reconnect").addEventListener("click", () => {
  $("bridge").textContent = "กำลังค้นหา bridge…";
  chrome.runtime.sendMessage({ genclip: "popup.reconnect" }, () => refresh());
});

$("open").addEventListener("click", () => {
  const port = $("open").dataset.port;
  if (port) chrome.tabs.create({ url: `http://127.0.0.1:${port}/` });
});

refresh();
setInterval(refresh, 2000);
