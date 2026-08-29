// Electron main process. Hosts the bridge IN this process (no child process, no
// second Node install) and points one window at it.
//
// Why the bridge still speaks HTTP rather than IPC: the Chrome extension is a
// separate browser process and can only reach us over loopback HTTP, and it is
// non-negotiable for Flow (the labs.google session cookie is HttpOnly, and
// grecaptcha.enterprise only exists on the real page). Since that server has to
// exist anyway, the renderer uses it too — which is also what keeps `npm run
// bridge` working as a plain browser app with no Electron installed.

import { app, BrowserWindow, Menu, screen, shell } from "electron";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

// The handoff design is laid out for 1560px, and web/styles.css compacts its
// sidebar/rail/gutters below that so a 1366 laptop still fits with no page
// scroll. 1120 is where the queue table genuinely runs out of room — below it
// the page scrolls sideways rather than mangling.
const IDEAL_WIDTH = 1560;
const IDEAL_HEIGHT = 960;
const MIN_WIDTH = 1120;
const MIN_HEIGHT = 700;

let win = null;

async function boot() {
  const { start } = await import(join(ROOT, "server", "bridge.mjs"));
  const { url } = await start();

  // Opening at IDEAL_WIDTH on a 1366 laptop puts the window wider than the
  // screen — the right edge (metrics, log rail) lands off-display. Take the
  // design size only where it actually fits.
  const { width: availW, height: availH } = screen.getPrimaryDisplay().workAreaSize;

  win = new BrowserWindow({
    width: Math.max(MIN_WIDTH, Math.min(IDEAL_WIDTH, availW)),
    height: Math.max(MIN_HEIGHT, Math.min(IDEAL_HEIGHT, availH)),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    backgroundColor: "#ffffff",
    title: "GenClip Studio",
    autoHideMenuBar: true,
    webPreferences: {
      // The renderer talks to the bridge over HTTP only — it needs no Node
      // integration at all, so it doesn't get any.
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  // External links (a Flow URL, a product page) belong in the real browser, where
  // the operator is actually signed in — never inside this window.
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    shell.openExternal(target);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, target) => {
    if (!target.startsWith(url)) {
      event.preventDefault();
      shell.openExternal(target);
    }
  });

  await win.loadURL(url);
  win.on("closed", () => { win = null; });
}

Menu.setApplicationMenu(null);

app.whenReady().then(boot).catch((err) => {
  console.error("[genclip] boot failed:", err);
  app.exit(1);
});

app.on("window-all-closed", () => { app.quit(); });
app.on("activate", () => { if (!win) boot(); });
