import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { BrowserWindow } from "electron";
import { reviewDocument } from "./reviewDocument.js";
import { registerReviewWindow } from "./reviewWindow.js";

const mocks = vi.hoisted(() => ({
  register: vi.fn(), create: vi.fn(), protocol: { handle: vi.fn(), unhandle: vi.fn() }, filter: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcMain: { handle: mocks.register }, BrowserWindow: mocks.create,
  session: { fromPartition: () => ({
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(), protocol: mocks.protocol,
    webRequest: { onBeforeRequest: mocks.filter },
  }) },
}));
const snapshot = { worktreeId: "one", branch: "topic", path: "a.txt", head: "abcd", capturedAt: "now",
  patch: "diff --git a/a.txt b/a.txt\n@@ -1 +1 @@\n-old\n+</pre><script>bad()</script>", dark: false, truncated: false };

it("rejects mismatched and multi-file snapshots and renders code as inert text", () => {
  expect(() => reviewDocument({ ...snapshot, path: "b" })).toThrow();
  expect(() => reviewDocument({ ...snapshot, patch: snapshot.patch + "\ndiff --git a/b b/b\n+other" })).toThrow();
  const html = reviewDocument(snapshot);
  expect(html).not.toContain("<script>");
  expect(html).toContain("&lt;script&gt;");
  expect(html).toContain("default-src 'none'");
});

it("requires the owning main frame, denies network access and releases the snapshot on Escape", async () => {
  const parent = Object.assign(new EventEmitter(), { webContents: { mainFrame: {} }, isDestroyed: () => false });
  const sender = { sender: parent.webContents, senderFrame: parent.webContents.mainFrame };
  const wc = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
  let destroyed = false;
  const win = Object.assign(new EventEmitter(), { webContents: wc, removeMenu: vi.fn(), show: vi.fn(),
    loadURL: vi.fn(), isDestroyed: () => destroyed, close() { destroyed = true; win.emit("closed"); } });
  mocks.create.mockImplementation(() => win);
  registerReviewWindow(() => parent as unknown as BrowserWindow);
  const [channel, open] = mocks.register.mock.calls[0];
  expect(channel).toBe("flow:review-window");
  await expect(open({ ...sender, senderFrame: {} }, snapshot)).rejects.toThrow("主窗口");
  await expect(open({ ...sender, sender: {} }, snapshot)).rejects.toThrow("主窗口");
  const closed = open(sender, snapshot);
  await expect(open(sender, snapshot)).rejects.toThrow("已在独立窗口");
  expect(mocks.create).toHaveBeenCalledOnce();
  const prefs = mocks.create.mock.calls[0][0].webPreferences;
  expect(prefs).toMatchObject({ nodeIntegration: false, javascript: false, sandbox: true, webviewTag: false });
  expect(prefs.preload).toBeUndefined();
  expect(win.loadURL).toHaveBeenCalledWith("flow-review://local/snapshot");
  const done = vi.fn();
  mocks.filter.mock.calls[0][0]({ url: "https://invalid.example" }, done);
  expect(done).toHaveBeenCalledWith({ cancel: true });
  expect(wc.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: "deny" });
  wc.emit("before-input-event", { preventDefault: vi.fn() }, { type: "keyDown", key: "Escape" });
  await closed;
  expect(mocks.protocol.unhandle).toHaveBeenCalledWith("flow-review");
  expect(parent.listenerCount("closed")).toBe(0);
});
