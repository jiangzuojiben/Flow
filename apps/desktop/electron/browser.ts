import { session, type WebContents } from "electron";
import { matchShortcut, readShortcuts, type ShortcutOverrides } from "../src/workbench/keybindings.js";
import { previewPickScript } from "./previewPick.js";

// Preview pages must not share the renderer's cookies, permissions, preload,
// websocket or command API. Partitions are ephemeral and scoped to a worktree.
export function configureBrowserTabs(host: WebContents, serverUrl: string, devUrl?: string) {
  const protectedPorts = new Set([new URL(serverUrl).port, devUrl && new URL(devUrl).port].filter(Boolean));
  const allowed = (value: string, mainFrame = true) => {
    try {
      const url = new URL(value);
      if (!mainFrame && ["data:", "blob:", "about:"].includes(url.protocol)) return true;
      return (mainFrame ? ["http:", "https:"] : ["http:", "https:", "ws:", "wss:"]).includes(url.protocol)
        && !protectedPorts.has(url.port) && !url.username && !url.password;
    } catch { return false; }
  };
  const configured = new Set<string>();
  const guests = new Map<number, WebContents>();
  let shortcuts: ShortcutOverrides = {};
  host.ipc.on("flow:preview-shortcuts", (event, value: unknown) => {
    if (event.sender === host && event.senderFrame === host.mainFrame) shortcuts = readShortcuts(value);
  });
  host.ipc.handle("flow:pick-preview-element", async (event, id, x, y, detail) => {
    const guest = guests.get(id);
    if (event.senderFrame !== host.mainFrame || !guest || guest.isDestroyed()) return null;
    const from = guest.getURL();
    const code = previewPickScript(x, y, detail);
    if (!code || !allowed(from)) return null;
    // No guest preload or page-side bridge. Only a fixed, read-only DOM
    // measurement runs, with the page's own JavaScript in a different world.
    const result = await guest.executeJavaScriptInIsolatedWorld(1701, [{ code }]);
    return !guest.isDestroyed() && from === guest.getURL() ? result : null;
  });

  host.on("will-attach-webview", (event, prefs, params) => {
    const partition = params.partition || prefs.partition;
    if (!partition || !/^flow-preview-[a-f0-9-]{36}$/.test(partition) || !allowed(params.src)) {
      event.preventDefault();
      return;
    }
    delete prefs.preload;
    prefs.nodeIntegration = false;
    prefs.nodeIntegrationInSubFrames = false;
    prefs.nodeIntegrationInWorker = false;
    prefs.sandbox = true;
    prefs.contextIsolation = true;
    prefs.webviewTag = false;
    prefs.webSecurity = true;
    prefs.allowRunningInsecureContent = false;
    prefs.partition = partition;
    if (configured.has(partition)) return;
    const preview = session.fromPartition(partition);
    preview.setPermissionRequestHandler((_wc, _permission, done) => done(false));
    preview.setPermissionCheckHandler(() => false);
    preview.setDevicePermissionHandler(() => false);
    preview.on("will-download", e => e.preventDefault());
    preview.webRequest.onBeforeRequest((details, done) => {
      done({ cancel: !allowed(details.url, details.resourceType === "mainFrame") });
    });
    configured.add(partition);
  });

  host.on("did-attach-webview", (_event, guest) => {
    const id = guest.id;
    guests.set(id, guest);
    guest.once("destroyed", () => guests.delete(id));
    if (process.env.FLOW_E2E === "1") guest.setBackgroundThrottling(false);
    guest.setWindowOpenHandler(() => ({ action: "deny" }));
    guest.on("will-navigate", (event, url) => { if (!allowed(url)) event.preventDefault(); });
    guest.on("will-redirect", (event, url) => { if (!allowed(url)) event.preventDefault(); });
    guest.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.isComposing || input.modifiers.includes("altgr") || host.isDestroyed()) return;
      // Never relay arbitrary web page typing, text values or terminal/editor-only keys.
      const chord = { code: input.code, ctrlKey: input.control, metaKey: input.meta, altKey: input.alt, shiftKey: input.shift };
      const action = matchShortcut({ ...chord, key: input.key }, "browser", shortcuts);
      if (!action || action === "removeWorkspace") return;
      event.preventDefault();
      if (!input.isAutoRepeat) host.send("flow:preview-shortcut", { id, ...chord });
    });
  });
}
