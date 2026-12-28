import { EventEmitter } from "node:events";
import { describe, expect, test, vi } from "vitest";
import type { BrowserWindow } from "electron";
import { registerNotifications } from "./notifications.js";

const ipc = vi.hoisted(() => ({ handle: vi.fn(), removeHandler: vi.fn(), supported: vi.fn(() => true), show: vi.fn() }));
vi.mock("electron", () => ({
  ipcMain: ipc,
  Notification: class extends EventEmitter {
    static isSupported = ipc.supported;
    close = vi.fn();
    constructor(readonly options: object) { super(); }
    show() { ipc.show(this); }
  },
}));

const target = { kind: "question", id: "request", worktreeId: "work", sessionId: "chat" };
function setup() {
  vi.clearAllMocks();
  const win = Object.assign(new EventEmitter(), {
    webContents: { mainFrame: {}, send: vi.fn(), isDestroyed: vi.fn(() => false) },
    restore: vi.fn(), show: vi.fn(), focus: vi.fn(), isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false), isFocused: vi.fn(() => true),
  });
  registerNotifications(win as unknown as BrowserWindow);
  const send = ipc.handle.mock.lastCall![1];
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  return { send, win, event };
}

describe("native notification IPC", () => {
  test("returns only opaque batch routing data and never echoes the brief", () => {
    const { send, event, win } = setup();
    const run = { kind: "dispatch", id: "batch", worktreeId: "work", failed: true };
    expect(send(event, { ...run, failed: undefined }, false)).toBe(false);
    expect(send(event, { ...run, body: "private", goal: "private" }, false)).toBe(true);
    const notification = ipc.show.mock.lastCall![0];
    expect(notification.options).toEqual({ title: "Flow · 分派中有未完成的任务", body: "点击查看分派结果" });
    notification.emit("click");
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith("flow:notification-click", run);
  });

  test("rejects guests, subframes, unknown kinds, incomplete IDs and untyped focus flags", () => {
    const { send, event } = setup();
    expect(send({ ...event, sender: {} }, target, true)).toBe(false);
    expect(send({ ...event, senderFrame: {} }, target, true)).toBe(false);
    for (const value of [null, {}, { ...target, kind: "open-url" }, { ...target, id: "../cmd" },
      { ...target, worktreeId: "" }, { ...target, sessionId: undefined }, { ...target, id: "a".repeat(129) }]) {
      expect(send(event, value, false)).toBe(false);
    }
    expect(send(event, target, "false")).toBe(false);
    expect(ipc.show).not.toHaveBeenCalled();
  });

  test("checks native focus, keeps contents private and restores the owning window on a single click", () => {
    const { send, event, win } = setup();
    expect(send(event, target, true)).toBe(true);
    expect(ipc.show).not.toHaveBeenCalled();
    win.isMinimized.mockReturnValue(true);
    expect(send(event, { ...target, title: "private", body: "private" }, true)).toBe(true);
    const notification = ipc.show.mock.lastCall![0];
    expect(notification.options).toEqual({ title: "Flow · 智能体正在等待回答", body: "点击返回原会话" });
    notification.emit("click");
    notification.emit("click");
    expect(win.restore).toHaveBeenCalledOnce();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith("flow:notification-click", target);
  });

  test("allows explicit foreground delivery, ignores clicks after close and tolerates native errors", () => {
    const { send, event, win } = setup();
    ipc.supported.mockReturnValueOnce(false);
    expect(send(event, target, false)).toBe(false);
    ipc.show.mockImplementationOnce(() => { throw new Error("unavailable"); });
    expect(send(event, target, false)).toBe(false);
    expect(send(event, target, false)).toBe(true);
    win.isDestroyed.mockReturnValue(true);
    win.emit("closed");
    expect(ipc.removeHandler).toHaveBeenCalledWith("flow:notify");
    expect(ipc.show.mock.lastCall![0].close).toHaveBeenCalledOnce();
    ipc.show.mock.lastCall![0].emit("click");
    expect(win.focus).not.toHaveBeenCalled();
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  test("reports native failures without diagnostics and keeps delivering later notices", () => {
    const { send, event, win } = setup();
    expect(send(event, target, false)).toBe(true);
    const failed = ipc.show.mock.lastCall![0];
    failed.emit("failed", {}, "private OS diagnostic");
    failed.emit("failed");
    failed.emit("click");
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith("flow:notification-failed");
    expect(win.focus).not.toHaveBeenCalled();
    expect(send(event, target, false)).toBe(true);
    const next = ipc.show.mock.lastCall![0];
    next.emit("click");
    next.emit("failed");
    expect(win.webContents.send.mock.calls).toEqual([
      ["flow:notification-failed"], ["flow:notification-click", target],
    ]);
  });

  test("does not report normal closes, late failures or a synchronous exception twice", () => {
    const { send, event, win } = setup();
    ipc.show.mockImplementationOnce(() => { throw new Error("private"); });
    expect(send(event, target, false)).toBe(false);
    ipc.show.mock.lastCall![0].emit("failed");
    expect(send(event, target, false)).toBe(true);
    const closed = ipc.show.mock.lastCall![0];
    closed.emit("close");
    closed.emit("failed");
    expect(send(event, target, false)).toBe(true);
    win.webContents.isDestroyed.mockReturnValueOnce(true);
    ipc.show.mock.lastCall![0].emit("failed");
    expect(send(event, target, false)).toBe(true);
    const pending = ipc.show.mock.lastCall![0];
    win.emit("closed");
    pending.emit("failed");
    expect(win.webContents.send).not.toHaveBeenCalled();
  });
});
