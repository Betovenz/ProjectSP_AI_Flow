// Finding a button on an Android screen, checked against dumps captured from a
// real phone (tools/fixtures/ui/, POCO 2410FPCC5G · Android 14 · 720x1640 · 320dpi).
//
// Every assertion here failed on the shipped code, and each one was found by
// running the Shopee flow against that phone rather than by reading:
//
//   1. The flow reported "เข้าหน้าสร้างโพสต์ไม่ได้" and restarted forever. Cause:
//      SCREEN.live_video was recognised by `tab_bar_button_video_and_live` and the
//      label "Live & Video" — both of which are the bottom-bar TAB BUTTON and are
//      therefore present on the home screen. The check passed while still on home,
//      so the tap it existed to make never happened.
//   2. What that tab actually opens on this account is Shopee's ยืนยันตัวตน page.
//      `/ยืนยันตัวตน/` was already in CAPTCHA_STRONG and matched it correctly — but
//      captchaPresent() was only called at two points, neither of them after this
//      tap, so a blocked account was reported as a broken selector.
//   3. All six bottom tabs expose their content-desc on a node with
//      clickable="false". "Tap the node that matched" aims at something that does
//      not take taps; the tappable thing is an ancestor with no id, text or desc.
//   4. Thumbnail detection used `w > 100 && h > 100`. At this phone's density that
//      is ~50dp, the size of an ordinary icon.
import { readFileSync } from "node:fs";

let pass = 0; const fails = [];
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };

const ui = await import(new URL("../server/ui-tree.mjs", import.meta.url));
const fixture = (n) => readFileSync(new URL(`fixtures/ui/${n}.xml`, import.meta.url), "utf8");
const HOME = fixture("shopee-home");
const shopeeSrc = readFileSync(new URL("../server/post-shopee.mjs", import.meta.url), "utf8");
const VERIFY = fixture("shopee-verify");

// ── 1. the screen size comes from the tree, not from `wm size` ─────────────
const home = ui.parseTree(HOME);
const verify = ui.parseTree(VERIFY);
ok("the root node gives the window size", home.width === 720 && home.height === 1640,
  `${home.width}x${home.height}`);
ok("…on every dump, not just one", verify.width === 720 && verify.height === 1640,
  `${verify.width}x${verify.height}`);
ok("the tree really is a tree", home.nodes.some((n) => n.depth > 3 && n.parent),
  "a flat scan cannot answer which ancestor takes the tap");
ok("children are linked both ways",
  home.nodes.every((n) => !n.parent || n.parent.children.includes(n)));

// ── 2. the tap lands on the ancestor that is clickable ─────────────────────
const tab = ui.pickTarget(home, { desc: /tab_bar_button_video_and_live/ });
ok("the Live & Video tab is found", Boolean(tab));
ok("…the node that MATCHED is not clickable", tab && tab.matched.clickable === false,
  "if this ever becomes true the fixture changed, not the code");
ok("…so the tap is aimed at an ancestor", tab && tab.via === "ancestor", tab?.via);
ok("…and that ancestor is the tab cell, not the whole page",
  tab && tab.node.w < home.width / 2 && tab.node.h < 200,
  tab && `${tab.node.w}x${tab.node.h}`);
ok("the tap point is inside the matched icon's own box",
  tab && tab.x >= tab.matched.x1 && tab.x <= tab.matched.x2,
  tab && `x=${tab.x} vs [${tab.matched.x1},${tab.matched.x2}]`);

// A clickable ancestor that covers the page is not "the button" — tapping its
// centre is tapping the middle of the screen.
{
  const fake = { x1: 100, y1: 100, x2: 140, y2: 140, cx: 120, cy: 120, area: 1600, clickable: false, enabled: true };
  fake.parent = { x1: 0, y1: 0, x2: 720, y2: 1640, cx: 360, cy: 820, area: 720 * 1640, clickable: true, enabled: true, parent: null };
  const t = ui.tapTarget(fake, home);
  ok("a full-screen clickable ancestor is refused", t.via === "label" && t.x === 120, t.via);
}

// ── 3. the screen check no longer fires on the wrong screen ────────────────
// ref9's own selector set (`live_video_page_ready`), which is what this went back
// to. Two earlier sets were wrong in different ways and both are kept here as the
// thing the fix is measured against:
//   * the shipped one matched the bottom-bar TAB BUTTON, which every screen has;
//   * mine matched `container_audience`, which is the live stream's viewer panel
//     and only exists while a stream is actually playing.
// ref9's entries are all top-bar CONTENT of the page, so no exclusion list is
// needed to keep them off the home screen — they were never on it.
const LIVE_SHIPPED = [/tab_bar_button_video_and_live/, /Live &amp; Video/, /Live & Video/];
const LIVE_REF9 = [
  /content-desc="click top right create icon"/,
  /content-desc="click search icon"/,
  /content-desc="click 0 tab"/,
  /content-desc="click 1 tab"/,
  /text="วิดีโอ"/, /text="Live"/, /text="สำหรับคุณ"/,
];
ok("the SHIPPED markers really do fire on the home screen",
  ui.onScreen(HOME, LIVE_SHIPPED) === true,
  "this is the bug, kept so the fix is measured against it");
ok("ref9's markers do not", ui.onScreen(HOME, LIVE_REF9) === false, "home stays home");
ok("…and they do fire on the page itself",
  ui.onScreen(fixture("shopee-livevideo"), LIVE_REF9) === true);
ok("…without needing an exclusion list", !/not: \[/.test(readFileSync(new URL("../server/post-shopee.mjs", import.meta.url), "utf8")),
  "an exclusion list was compensating for markers that pointed at the wrong thing");
ok("every one of ref9's markers is actually in the flow",
  LIVE_REF9.every((re) => readFileSync(new URL("../server/post-shopee.mjs", import.meta.url), "utf8").includes(re.source)),
  "porting six of seven silently drops the version-drift cover they exist for");
ok("an empty screen spec matches nothing", ui.onScreen(HOME, undefined) === false);

// The same mistake, found three times in this one file: a screen was identified by
// a control that lives on the screen being LEFT. Each destination is checked here
// against the dump of its own source, because that is the pair that was confused.
const SOURCE_OF = {
  live_video: ["shopee-home", [/content-desc="click top right create icon"/, /content-desc="click 0 tab"/]],
  gallery: ["shopee-create", [/rv_gallery/, /tabs_gallery/]],
  caption: ["shopee-gallery", [/tv_pick_top_next/]],
};
for (const [screen, [source, markers]] of Object.entries(SOURCE_OF)) {
  ok(`"${screen}" is not already true on the screen it is reached FROM (${source})`,
    ui.onScreen(fixture(source), markers) === false,
    "a marker that is on the source screen makes the flow skip the tap that leaves it");
}
ok("the picker's own ถัดไป is gone from the caption markers",
  !/caption: \[[^\]]*tv_pick_next\//.test(shopeeSrc),
  "tv_pick_next IS the คลังภาพ picker's Next button — measured on the gallery dump");
ok("…and it really is in the gallery dump", /tv_pick_next/.test(fixture("shopee-gallery")));

// ── 4. the blocked account is reported as blocked ──────────────────────────
const CAPTCHA_STRONG = [/NEW_CAPTCHA/, /captcha_view/, /ยืนยันตัวตน/, /ลากชิ้นส่วน/, /ชิ้นส่วนที่หายไป/];
const isCaptcha = (xml) => CAPTCHA_STRONG.some((re) => re.test(xml));
ok("the page the tab opens is recognised as a verification wall", isCaptcha(VERIFY));
ok("…and the home screen is not", isCaptcha(HOME) === false);
ok("the verification page is not mistaken for Live & Video",
  ui.onScreen(VERIFY, LIVE_REF9) === false);

const shopee = readFileSync(new URL("../server/post-shopee.mjs", import.meta.url), "utf8");
// Scoped to tapAndVerify's own body. A file-wide count passed even with the check
// deleted, because other functions contain the same expression — the assertion has
// to look where the behaviour lives.
const tapBody = (shopee.match(/async function tapAndVerify[\s\S]*?\n\}/) || [""])[0];
ok("tapAndVerify itself looks for a blocker", /blockedBy\(/.test(tapBody),
  "the wall appears after the tab tap, where the old code never looked");
ok("…both before the tap and after it",
  (tapBody.match(/blockedBy\(/g) || []).length === 2,
  "a screen can be clean on arrival and blocked one tap later");

// Every call site, not "at least one". Counted rather than spot-checked because
// the miss that mattered was a single unhandled site: the result took a non-empty
// STRING, which is truthy, so `if (!r)` read a blocked step as a successful one and
// the run reported the clip as live on Shopee.
const callSites = (shopee.match(/await tapAndVerify\(serial/g) || []).length;
const guarded = (shopee.match(/if \(blocked\(/g) || []).length;
ok("every tapAndVerify result is checked for a blocker", callSites > 0 && guarded === callSites,
  `${guarded} guarded / ${callSites} call sites`);
ok("…and the final Post press is one of them",
  /if \(blocked\(posted,[^)]*\)\)[\s\S]{0,160}if \(!posted\)/.test(shopee),
  "checked after !posted, a blocked run reports success");

// The two failures a step can have are not the same failure.
ok("a tap that landed is distinguished from a target never found",
  /return tapped \? "no-move" : false;/.test(shopee),
  "reporting both as \"not found\" points the operator at the one thing that works");
// Every outcome names the step it came from. Before this the "no-move" sentence
// was hard-coded about the Live & Video tab, so when the SECOND ถัดไป press failed
// the run blamed a tab that had passed cleanly forty seconds earlier — a message
// pointing at a working screen is worse than none.
ok("…and every blocker names the step it came from",
  /const blocked = \(r, where\)/.test(shopee),
  "one hard-coded sentence reused at seven call sites can only be right at one of them");
const wheres = [...shopee.matchAll(/if \(blocked\([a-zA-Z0-9_]+, "([^"]+)"\)\)/g)].map((m) => m[1]);
ok("…and the names are the operator's words for the buttons",
  wheres.length === callSites && new Set(wheres).size >= 5,
  JSON.stringify(wheres));
ok("the blocker list covers Android's permission dialog",
  /permission_allow_foreground_only_button/.test(shopee),
  "every device shows it once, and it is not ours to answer");
ok("…and the operator is told to fix it and resume, not that a selector broke",
  /กดเล่นต่อ/.test(shopee));

ok("the flat regex scan is gone", !/function findNodes/.test(shopee));
// ref9's stale-hierarchy guard, which this port had left out. Its absence is what
// turned three empty dumps into three "หา target ไม่เจอ" against a screen that had
// the button the whole time.
ok("an unreadable dump is not treated as an answer", /function hierarchyIsLive/.test(shopee),
  "ref9's _ui_hierarchy_is_live — a snapshot with nothing clickable or scrollable is broken, not empty");
ok("…and it is actually consulted, before and after the tap",
  (tapBody.match(/hierarchyIsLive\(/g) || []).length === 2);
ok("…without charging the attempt", /attempt -= 1;/.test(tapBody),
  "a dump that described nothing cost a retry the operator needed");
ok("…and it gives up on the phone eventually", /MAX_STALE_READS/.test(shopee));

// ── 4b. STEP 1 · opening the app ───────────────────────────────────────────
// Measured on the POCO: a cold start reaches a finished home screen at 9.0s. The
// old code slept a flat 3.5s, and at that moment the bottom bar carries five of
// its six tabs — the missing one is Live & Video, the exact control step 3 then
// fails to find.
// Every run starts from a dead app — the operator asked for this explicitly, and
// it is the only thing that makes "step 1" mean the same thing twice: a Shopee left
// on a caption page answers `launch` by showing that page again, discard dialog and
// all, and then every screen check downstream is measured against the wrong screen.
ok("the app is started cold, not resumed", /adb\.forceStop\(serial, PKG\)/.test(shopee),
  "launch on a Shopee left on a caption page shows that page again");
{
  const stop = shopee.indexOf("adb.forceStop(serial, PKG)");
  const launch = shopee.indexOf("adb.launch(serial, PKG)");
  ok("…and the stop comes BEFORE the launch", stop > 0 && stop < launch, `${stop} vs ${launch}`);
  ok("…with only one way into the app at all",
    (shopee.match(/adb\.launch\(/g) || []).length === 1,
    "a second launch path is a second way to start from a screen nobody checked");
  ok("…and only one force-stop, so the two cannot drift apart",
    (shopee.match(/adb\.forceStop\(/g) || []).length === 1);
}
ok("the fixed post-launch sleep is gone", !/await sleep\(3500\)/.test(shopee),
  "3.5s is shorter than this phone takes and longer than another phone needs");
ok("it waits on a condition instead", /const opened = await waitUntil\(/.test(shopee));
ok("…and the condition counts the bottom bar", /tab_bar_button\/\.test\(n\.desc\)\)\.length >= TAB_COUNT/.test(shopee),
  "'home screen is up' alone is true while the bar is still filling");
ok("…with the count named, not inlined", /const TAB_COUNT = 6;/.test(shopee));
ok("a timeout says how far it got", /แถบล่าง \$\{tabs\}\/\$\{TAB_COUNT\}/.test(shopee),
  "\"not ready\" without a number cannot be acted on");

// ── 5. sizes are fractions of the screen, not pixels ───────────────────────
// The old rule, run against this phone: 100px at density 320 is ~50dp, and the
// bottom-bar icons are 50x50px. They pass a test meant to identify video
// thumbnails, which is the whole problem.
const icons = home.nodes.filter((n) => n.desc.startsWith("tab_bar_button"));
ok("the bottom-bar icons are 50x50 on this phone",
  icons.length === 6 && icons.every((n) => n.w === 50 && n.h === 50),
  icons.map((n) => `${n.w}x${n.h}`).join(","));
ok("…and the fraction filter excludes them",
  ui.rankTargets(home, { desc: /tab_bar_button/ }, { minArea: 0.004 }).length === 0,
  "50x50 of 720x1640 is 0.2% of the screen");
ok("…while the same filter keeps something thumbnail-sized",
  ui.rankTargets(home, { desc: /tab_bar_button/ }, { minArea: 0.001 }).length === 6,
  "the filter must be a threshold, not a blanket reject");

// ── 6. picking is by score, and is stable ──────────────────────────────────
ok("an id outranks a text match",
  ui.rankTargets(home, { id: /title/ })[0]?.score > ui.rankTargets(home, { text: /Mall/ })[0]?.score);
ok("ranking is deterministic", JSON.stringify(ui.rankTargets(home, { desc: /tab_bar_button/ }).map((r) => r.matched.index))
  === JSON.stringify(ui.rankTargets(home, { desc: /tab_bar_button/ }).map((r) => r.matched.index)));
ok("no match returns null, not a wrong guess",
  ui.pickTarget(home, { id: /this_id_does_not_exist/ }) === null);
ok("a spec with no fields matches nothing", ui.pickTarget(home, {}) === null);

console.log(`uitree: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
process.exit(fails.length ? 1 : 0);
