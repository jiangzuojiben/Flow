import { randomUUID } from "node:crypto";
import { BrowserWindow, ipcMain, session } from "electron";
import { reviewDocument } from "./reviewDocument.js";
import type { ReviewSnapshot } from "../src/types/desktop.js";

export function registerReviewWindow(owner: () => BrowserWindow | null) {
  const reviews = new Map<string, BrowserWindow>();
  ipcMain.handle("flow:review-window", async (event, snapshot: ReviewSnapshot) => {
    const parent = owner();
    if (!parent || parent.isDestroyed() || event.sender !== parent.webContents ||
        event.senderFrame !== parent.webContents.mainFrame) throw new Error("仅主窗口可打开评审。");
    const html = reviewDocument(snapshot);
    const key = JSON.stringify([snapshot.worktreeId, snapshot.path]);
    if (reviews.has(key)) throw new Error("该文件已在独立窗口中评审。");
    // A private, non-persistent partition serves just one immutable document.
    // No workbench preload, scripts, cookies or network access.
    const isolated = session.fromPartition("review-" + randomUUID(), { cache: false });
    const url = "flow-review://local/snapshot";
    isolated.setPermissionCheckHandler(() => false);
    isolated.setPermissionRequestHandler((_wc, _permission, respond) => respond(false));
    isolated.webRequest.onBeforeRequest((request, done) => done({ cancel: request.url !== url }));
    isolated.protocol.handle("flow-review", request => request.url === url
      ? new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } })
      : new Response(null, { status: 403 }));
    const win = new BrowserWindow({
      parent, width: 940, height: 730, minWidth: 400, minHeight: 320, show: false, autoHideMenuBar: true,
      backgroundColor: snapshot.dark ? "#161616" : "#ffffff",
      webPreferences: { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
        webviewTag: false, javascript: false, devTools: false, spellcheck: false, navigateOnDragDrop: false },
    });
    reviews.set(key, win);
    win.removeMenu();
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => event.preventDefault());
    win.webContents.on("will-redirect", event => event.preventDefault());
    win.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "Escape") { event.preventDefault(); win.close(); }
    });
    const destroy = () => { if (!win.isDestroyed()) win.destroy(); };
    parent.once("closed", destroy);
    win.webContents.once("render-process-gone", destroy);
    const closed = new Promise<void>(resolve => win.once("closed", () => {
      parent.off("closed", destroy);
      reviews.delete(key);
      isolated.protocol.unhandle("flow-review");
      resolve();
    }));
    try {
      await win.loadURL(url);
      if (!win.isDestroyed()) win.show();
      await closed;
    } finally { destroy(); }
  });
}
