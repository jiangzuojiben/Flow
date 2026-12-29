// Bundle this and preload.ts as separate CommonJS entries, then launch this
// entry in Electron with an isolated --user-data-dir. No Flow runtime needed.
import { app, BrowserWindow } from "electron";
import { once } from "node:events";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { registerReviewWindow } from "./reviewWindow.js";

function finish(error?: unknown) {
  writeFileSync(join(__dirname, "review-result.txt"), error ? String(error) : "passed");
  app.exit(error ? 1 : 0);
}

app.disableHardwareAcceleration();
setTimeout(() => finish("Timed out"), 20000).unref();
app.whenReady().then(async () => {
  const main = new BrowserWindow({ show: false, webPreferences: { preload: join(__dirname, "preload.cjs") } });
  registerReviewWindow(() => main);
  await main.loadURL("about:blank");
  const created = once(app, "browser-window-created");
  const snapshot = { worktreeId: "one", branch: "test", path: "first.ts", head: "abcd", capturedAt: "2026-01-01",
    patch: "diff --git a/first.ts b/first.ts\n@@ -1 +1 @@\n-old\n+immutableSnapshot", dark: true, truncated: false };
  await main.webContents.executeJavaScript(`window.done =
    window.flowDesktop.openReviewWindow(${JSON.stringify(snapshot)}).then(() => true); true`);
  const [, win] = await created as [unknown, BrowserWindow];
  if (!win.isVisible()) await once(win, "show");
  assert.notEqual(win.webContents.session, main.webContents.session);
  assert.equal(win.webContents.getURL(), "flow-review://local/snapshot");
  await main.webContents.executeJavaScript('document.body.textContent = "session two"');
  assert.match(win.getTitle(), /first\.ts/);
  const found = new Promise<number>(resolve => win.webContents.on("found-in-page", (_, result) => {
    if (result.finalUpdate) resolve(result.matches);
  }));
  win.webContents.findInPage("immutableSnapshot");
  assert.equal(await found, 1);
  assert.equal(BrowserWindow.getAllWindows().length, 2);
  const closed = once(win, "closed");
  win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
  await closed;
  assert.equal(await main.webContents.executeJavaScript("window.done"), true);
  assert.equal(BrowserWindow.getAllWindows().length, 1);
}).then(() => finish(), finish);
