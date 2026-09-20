// One way to find a button on an Android screen, shared by every phone flow.
//
// It replaces two near-identical copies of a flat regex scan (one in
// post-shopee.mjs, one in post-tiktok-app.mjs) that between them carried four
// device-dependent assumptions. Each is answered here, and each is answered with
// something the DEVICE reports rather than a number we picked:
//
//   1. Screen size came from `wm size`, whose output can be two lines —
//      "Physical size: 1080x2400" and "Override size: 720x1600" — and the regex
//      took the first. UI bounds are in the OVERRIDE space, so on any phone with a
//      display-size setting applied, every computed coordinate was wrong. The root
//      node's own bounds is the window rect in exactly the coordinate space every
//      other node is measured in, so it is read from there and `wm size` is not
//      needed at all. It is also correct for split-screen and foldables, which
//      `wm size` is not.
//
//   2. The matching node is often not the clickable one. Measured on the operator's
//      POCO: all five Shopee bottom-tab items expose `content-desc="tab_bar_button_*"`
//      and every one of them is `clickable="false"` — the tappable thing is an
//      ancestor with no id, text or desc at all. A flat scan cannot see that, so
//      this parses a real tree with parent links and walks up.
//
//   3. Size thresholds were absolute pixels (`w > 100 && h > 100` for a gallery
//      thumbnail). At the POCO's density of 320 that is ~50dp, which is the size of
//      an ordinary icon — so icons pass the "is this a video thumbnail" test. At
//      density 480 it is ~21dp and almost everything passes. Sizes here are
//      fractions of the screen the device just reported.
//
//   4. `findNodes(...)[0]` took the first match in document order, which is not a
//      reason to prefer anything. Candidates are scored on what matched (an id is
//      worth more than a localised string), whether they are usable, and whether
//      their size is plausible.
//
// Nothing here talks to a device — it takes the XML and returns coordinates — so
// it is tested against dumps captured from real phones (tools/fixtures/ui/).

/** Attributes worth reading. Everything else in a uiautomator node is noise here. */
function attrs(tag) {
  const get = (name) => {
    const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`));
    return m ? m[1] : "";
  };
  const bounds = tag.match(/bounds="\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]"/);
  return {
    id: get("resource-id"),
    text: get("text"),
    desc: get("content-desc"),
    cls: get("class"),
    pkg: get("package"),
    clickable: /\bclickable="true"/.test(tag),
    scrollable: /\bscrollable="true"/.test(tag),
    enabled: !/\benabled="false"/.test(tag),
    x1: bounds ? Number(bounds[1]) : 0,
    y1: bounds ? Number(bounds[2]) : 0,
    x2: bounds ? Number(bounds[3]) : 0,
    y2: bounds ? Number(bounds[4]) : 0,
  };
}

/**
 * Parse a uiautomator dump into a tree with parent links.
 *
 * A stack, not a regex sweep: the parent chain is the whole point — without it
 * there is no way to answer "which ancestor of this label is the thing that
 * actually receives the tap".
 *
 * @returns {{root:object|null, nodes:object[], width:number, height:number}}
 *   `width`/`height` are the ROOT NODE's bounds — the window as the app sees it.
 */
export function parseTree(xml = "") {
  const nodes = [];
  const stack = [];
  let root = null;

  for (const m of String(xml).matchAll(/<node\b[^>]*?(\/?)>|<\/node>/g)) {
    if (m[0] === "</node>") { stack.pop(); continue; }
    const node = {
      ...attrs(m[0]),
      index: nodes.length,
      parent: stack.length ? stack[stack.length - 1] : null,
      children: [],
      depth: stack.length,
    };
    node.w = node.x2 - node.x1;
    node.h = node.y2 - node.y1;
    node.area = Math.max(0, node.w) * Math.max(0, node.h);
    node.cx = Math.round((node.x1 + node.x2) / 2);
    node.cy = Math.round((node.y1 + node.y2) / 2);
    node.parent?.children.push(node);
    nodes.push(node);
    if (!root) root = node;
    // Self-closing tags have no matching </node>.
    if (m[1] !== "/") stack.push(node);
  }

  return {
    root,
    nodes,
    width: root ? root.x2 : 0,
    height: root ? root.y2 : 0,
  };
}

// What a match was based on, and how much that is worth. An id is a contract; a
// text string is a translation that changes with the phone's language.
const WEIGHT = { id: 100, desc: 70, text: 45, cls: 15 };

function matchScore(node, spec) {
  let score = 0;
  let matched = false;
  for (const field of ["id", "desc", "text", "cls"]) {
    const want = spec[field];
    if (!want) continue;
    const value = node[field];
    if (!value) continue;
    const hit = want instanceof RegExp ? want.test(value) : String(value).includes(want);
    if (hit) { score += WEIGHT[field]; matched = true; }
  }
  return matched ? score : -1;
}

/**
 * The node that actually receives a tap for `node`.
 *
 * Walks up to the nearest clickable ancestor, but refuses one that is far larger
 * than what matched: a clickable full-screen container's centre is not "the
 * button", it is the middle of the page. When the ancestor is implausible the
 * matched node's own centre is used, which is what the old code always did.
 */
export function tapTarget(node, { width, height } = {}) {
  const screenArea = (width || 0) * (height || 0);
  let up = node.parent;
  let hops = 0;
  while (up && hops < 6) {
    if (up.clickable && up.enabled) {
      const tooBig = screenArea > 0 && up.area > screenArea * 0.5;
      const wayBigger = node.area > 0 && up.area > node.area * 25;
      if (!tooBig && !wayBigger) return { node: up, x: up.cx, y: up.cy, via: "ancestor" };
      break;
    }
    up = up.parent;
    hops += 1;
  }
  return { node, x: node.cx, y: node.cy, via: node.clickable ? "self" : "label" };
}

/**
 * Best candidate for `spec`, or null.
 *
 * `spec`: { id, desc, text, cls } — string (substring) or RegExp per field, OR'd
 * together, weighted by field. Options:
 *   minArea / maxArea — as a FRACTION of the screen, not pixels.
 *   within — {x1,y1,x2,y2} region the node's centre must fall inside.
 *   requireClickable — reject candidates with no clickable self or ancestor.
 */
export function pickTarget(tree, spec, opts = {}) {
  const list = rankTargets(tree, spec, opts);
  return list.length ? list[0] : null;
}

/** Every candidate, best first — for logging what was rejected and why. */
export function rankTargets(tree, spec, opts = {}) {
  const { width, height } = tree;
  const screenArea = width * height;
  const out = [];

  for (const node of tree.nodes) {
    const base = matchScore(node, spec);
    if (base < 0) continue;
    if (!node.enabled) continue;
    if (node.area <= 0) continue;

    const frac = screenArea > 0 ? node.area / screenArea : 0;
    if (opts.minArea != null && frac < opts.minArea) continue;
    if (opts.maxArea != null && frac > opts.maxArea) continue;
    if (opts.within) {
      const r = opts.within;
      if (node.cx < r.x1 || node.cx > r.x2 || node.cy < r.y1 || node.cy > r.y2) continue;
    }

    const target = tapTarget(node, tree);
    if (opts.requireClickable && target.via === "label") continue;

    let score = base;
    if (target.via === "self") score += 50;
    else if (target.via === "ancestor") score += 35;
    // A sliver or a full-page rectangle is rarely the control being looked for.
    if (frac > 0.0004 && frac < 0.5) score += 20; else score -= 30;

    out.push({ ...target, score, matched: node, frac });
  }

  // Deterministic: score, then document order. Never "whichever came first".
  out.sort((a, b) => b.score - a.score || a.matched.index - b.matched.index);
  return out;
}

/**
 * Children of a container — the right way to find "the items in a grid".
 *
 * The gallery-thumbnail problem in one call: instead of guessing that a thumbnail
 * is bigger than 100px, ask the scrolling container what its items are. Sorted in
 * document order, which for a grid is the on-screen order, so `[0]` genuinely is
 * the first cell.
 */
export function containerItems(tree, spec, { minArea = 0.01, requireClickable = true } = {}) {
  const holder = rankTargets(tree, spec, { requireClickable: false })[0]?.matched
    || tree.nodes.find((n) => n.scrollable);
  if (!holder) return [];
  const screenArea = tree.width * tree.height;
  return holder.children
    .filter((c) => c.area > 0 && (screenArea === 0 || c.area / screenArea >= minArea))
    .map((c) => ({ ...tapTarget(c, tree), matched: c }))
    // A RecyclerView's children are not all cells. Shopee's picker puts a plain
    // 719x256 View among them — bigger than a thumbnail and not tappable — so
    // "the first child" and "the first item" are different things.
    .filter((item) => !requireClickable || item.via !== "label");
}

/**
 * Is this dump the screen called `name`?
 *
 * `any` is what the screen must show; `not` is what proves it is a DIFFERENT
 * screen. The `not` list is not decoration — it is the fix for a shipped bug:
 * Shopee's "Live & Video" screen was recognised by `tab_bar_button_video_and_live`
 * and the label "Live & Video", both of which live in the bottom navigation bar
 * and are therefore on the home screen too. The check passed while still on home,
 * the flow skipped the tap it was there to make, and the next step failed looking
 * for a camera button on the home page.
 */
export function onScreen(xml, screen) {
  if (!screen) return false;
  const any = Array.isArray(screen) ? screen : (screen.any || []);
  const not = Array.isArray(screen) ? [] : (screen.not || []);
  if (not.some((re) => re.test(xml))) return false;
  return any.some((re) => re.test(xml));
}
