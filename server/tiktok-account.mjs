// Resolve WHO a captured TikTok session belongs to, from the bridge.
//
// PORTED FROM ref8 (`ai_studio/server.js`, `fetchTikTokAccountFromSession` and the
// three fetchers under it). The split it implements is the important part:
//
//   The EXTENSION captures cookies and, when a tiktok.com page happens to be open,
//   reads the account straight out of the page's SSR blob. It never calls a TikTok
//   API to find out who is signed in.
//
//   THIS FILE is the path that has to work when the page says nothing — a fresh
//   profile, a redirect, a feed that rendered logged-out. It replays the jar
//   against TikTok's own JSON APIs, which is something only a caller outside the
//   browser can do with an arbitrary account's cookies.
//
// Three endpoints, in ref8's order, because each answers something the previous
// one may not:
//
//   1. passport/web/account/info  → the signed-in identity. This is the only one
//      that answers "who am I" without being told a username first.
//   2. api/user/detail            → nickname, avatar, follower/video counts.
//   3. api/story/user_list        → the same fields again, from a different shape.
//      ref8 keeps it because #2 comes back thin on some sessions, and a channel
//      row with no avatar is one an operator cannot tell apart from the others.
//
// None of these is shop.tiktok.com. That origin answers the showcase list and
// product_link/check and nothing about identity — asking it for a user was the
// bug this module exists to replace.

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

// Overridable for the same reason server/tiktok.mjs overrides the shop origin: the
// interesting part of this file is the fallback chain — what happens when passport
// answers nothing, when user/detail comes back thin, when story has the avatar —
// and every one of those branches is unreachable in a test that first needs a real
// TikTok session to get in the door.
const WEB = process.env.GENCLIP_TIKTOK_WEB_ORIGIN || "https://www.tiktok.com";

/** One Cookie header from a stored jar, last value per name wins. */
export function cookieHeader(cookies = []) {
  const pairs = new Map();
  for (const c of cookies) {
    const name = String(c?.name || "").trim();
    const value = String(c?.value || "").trim();
    if (name && value) pairs.set(name, value);
  }
  return [...pairs.entries()].map(([n, v]) => `${n}=${v}`).join("; ");
}

/** The query-param tokens, from the explicit map or dug out of the jar. */
function tokenOf(session, name) {
  return session?.tokens?.[name] || (session?.cookies || []).find((c) => c.name === name)?.value || "";
}

async function getJson(url, session, { referer = "https://www.tiktok.com/", timeoutMs = 12_000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const cookie = cookieHeader(session?.cookies || []);
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: ac.signal,
      headers: {
        accept: "application/json, text/plain, */*",
        "accept-language": "th-TH,th;q=0.9,en;q=0.8",
        "user-agent": UA,
        referer,
        ...(cookie ? { cookie } : {}),
      },
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = { rawText: text.slice(0, 400) }; }
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// TikTok answers with 0 in whichever of these three fields the endpoint happens to
// use, so all three are checked. Reading only `code` treats a passport error as
// success, which is how a dead session becomes a channel row.
const statusOf = (body) => Number(body?.statusCode ?? body?.status_code ?? body?.code ?? 0);

function normalizeUser(user = {}, stats = {}, fallbackUniqueId = "") {
  const uniqueId = String(
    user.uniqueId || user.unique_id || user.username || user.user_name || fallbackUniqueId || "",
  ).replace(/^@/, "").trim();
  if (!uniqueId) return null;
  const avatar = user.avatarMedium || user.avatarLarger || user.avatarThumb
    || user.avatar_url || user.avatarUrl || user.avatar || "";
  return {
    id: String(user.id || user.user_id || user.uid || uniqueId),
    uniqueId,
    nickname: String(user.nickname || user.nickName || user.screen_name || user.name || uniqueId).trim() || uniqueId,
    avatar: String(avatar || ""),
    secUid: String(user.secUid || user.sec_uid || ""),
    followerCount: String(stats.followerCount || stats.follower_count || ""),
    videoCount: String(stats.videoCount || stats.video_count || ""),
  };
}

function fromBody(body = {}, fallbackUniqueId = "") {
  const info = body.userInfo || body.user_info || body.data?.userInfo || body.data?.user_info || body.data || body;
  const user = info.user || info.user_info || info;
  const stats = info.statsV2 || info.stats || user.statsV2 || user.stats || {};
  return normalizeUser(user, stats, fallbackUniqueId);
}

/**
 * Every user-shaped object anywhere in a response, ranked.
 *
 * passport/web/account/info does not put the account at a fixed path — the shape
 * differs by TikTok build — so ref8 walks the whole body and takes the richest
 * record rather than asserting one layout and breaking on the next deploy.
 */
function candidates(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) candidates(item, out);
    return out;
  }
  const hit = fromBody(value);
  if (hit) out.push(hit);
  for (const item of Object.values(value)) {
    if (item && typeof item === "object") candidates(item, out);
  }
  return out;
}

function score(a = {}) {
  let s = 0;
  if (a.uniqueId) s += 10;
  if (a.secUid) s += 4;
  if (a.avatar) s += 4;
  if (a.nickname && a.nickname !== a.uniqueId) s += 3;
  if (a.followerCount || a.videoCount) s += 2;
  return s;
}

const best = (list) => list.filter(Boolean).sort((a, b) => score(b) - score(a))[0] || null;

/** Merge two reads of the same account, preferring whichever field is filled. */
function merge(current = {}, incoming = {}) {
  const primary = score(incoming) >= score(current) ? incoming : current;
  const secondary = primary === incoming ? current : incoming;
  const out = { ...secondary, ...primary };
  for (const key of ["avatar", "nickname", "uniqueId", "secUid", "followerCount", "videoCount", "id"]) {
    if (!out[key] && (current[key] || incoming[key])) out[key] = current[key] || incoming[key];
  }
  return out;
}

// ── the three endpoints ─────────────────────────────────────────────────────
async function passportInfo(session) {
  const qs = new URLSearchParams({
    aid: "1988", app_name: "tiktok_web", device_platform: "web_pc",
    language: "th-TH", region: "TH",
  });
  const got = await getJson(`${WEB}/passport/web/account/info/?${qs}`, session);
  if (!got.ok) return null;
  return best(candidates(got.body));
}

async function userDetail(uniqueId, session) {
  const id = String(uniqueId || "").replace(/^@/, "").trim();
  if (!id) return null;
  const qs = new URLSearchParams({
    aid: "1988", app_language: "th-TH", app_name: "tiktok_web",
    browser_language: "th-TH", browser_name: "Mozilla", browser_online: "true",
    browser_platform: "Win32", browser_version: UA, channel: "tiktok_web",
    cookie_enabled: "true", device_platform: "web_pc", focus_state: "true",
    from_page: "user", history_len: "1", is_fullscreen: "false",
    is_page_visible: "true", language: "th-TH", os: "windows",
    priority_region: "TH", referer: `https://www.tiktok.com/@${id}`, region: "TH",
    root_referer: "https://www.tiktok.com/", screen_height: "768", screen_width: "1366",
    tz_name: "Asia/Bangkok", uniqueId: id, user_is_login: "true", webcast_language: "th-TH",
  });
  const msToken = tokenOf(session, "msToken");
  if (msToken) qs.set("msToken", msToken);
  const got = await getJson(`${WEB}/api/user/detail/?${qs}`, session, {
    referer: `https://www.tiktok.com/@${id}`,
  });
  if (!got.ok || statusOf(got.body) !== 0) return null;
  return fromBody(got.body, id) || best(candidates(got.body));
}

async function storyAccount(uniqueId, session) {
  const id = String(uniqueId || "").replace(/^@/, "").trim();
  if (!id) return null;
  const qs = new URLSearchParams({
    aid: "1988", app_language: "th-TH", app_name: "tiktok_web",
    browser_language: "th", browser_name: "Mozilla", browser_online: "true",
    browser_platform: "Win32", browser_version: UA, channel: "tiktok_web",
    cookie_enabled: "true", count: "30", cursor: "0", data_collection_enabled: "true",
    device_platform: "web_pc", focus_state: "false", from_page: "user",
    history_len: "3", isNonPersonalized: "false", is_fullscreen: "false",
    is_page_visible: "true", os: "windows", priority_region: "TH",
    referer: "https://www.tiktok.com/", region: "TH",
    root_referer: "https://www.tiktok.com/", screen_height: "768", screen_width: "1366",
    storyFeedScene: "3", tz_name: "Asia/Bangkok", user_is_login: "true",
    webcast_language: "th-TH",
  });
  const msToken = tokenOf(session, "msToken");
  if (msToken) qs.set("msToken", msToken);
  const odinId = tokenOf(session, "odin_tt") || tokenOf(session, "uid_tt");
  if (odinId) qs.set("odinId", odinId);
  const got = await getJson(`${WEB}/api/story/user_list/?${qs}`, session, {
    referer: `https://www.tiktok.com/@${id}`, timeoutMs: 15_000,
  });
  if (!got.ok || statusOf(got.body) !== 0) return null;

  const rows = got.body.storyUsers || got.body.data?.storyUsers
    || got.body.userList || got.body.data?.userList || [];
  const want = id.toLowerCase();
  for (const row of Array.isArray(rows) ? rows : []) {
    const user = row?.user || row?.user_info || row;
    const rowId = String(user?.uniqueId || user?.unique_id || user?.username || "")
      .replace(/^@/, "").trim().toLowerCase();
    if (rowId !== want) continue;
    return normalizeUser(user, row.statsV2 || row.stats || user.statsV2 || user.stats || {}, id);
  }
  return null;
}

/**
 * Who does this jar belong to?
 *
 * @param {{cookies:Array, tokens?:Object}} session
 * @param {{uniqueId?:string}} hint  a username the extension already read, if any —
 *        it lets the chain skip straight to the enrichment calls.
 * @returns {Promise<null|{id,uniqueId,nickname,avatar,secUid,...}>}
 */
export async function resolveAccount(session, { uniqueId: hint = "" } = {}) {
  if (!(session?.cookies || []).length) return null;

  let account = null;
  try {
    account = await passportInfo(session);
  } catch { /* network/timeout — the hint below may still carry us */ }
  if (!account && hint) account = { id: hint, uniqueId: String(hint).replace(/^@/, ""), nickname: hint, avatar: "", secUid: "" };
  if (!account?.uniqueId) return null;

  for (const step of [userDetail, storyAccount]) {
    try {
      const got = await step(account.uniqueId, session);
      if (got) account = merge(account, got);
    } catch { /* enrichment only — the identity above already stands */ }
  }
  return account;
}
