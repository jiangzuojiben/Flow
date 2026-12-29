import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  buildCloseDialogOptions,
  CLOSE_GUARD_CHANNEL,
  registerCloseGuard,
  type CloseGuardOptions,
} from "./closeGuard.js";

const mocks = vi.hoisted(() => ({
  on: vi.fn(),
  off: vi.fn(),
  showMessageBoxSync: vi.fn(),
}));

vi.mock("electron", () => ({
  ipcMain: { on: mocks.on, off: mocks.off },
  dialog: { showMessageBoxSync: mocks.showMessageBoxSync },
}));

function makeEvent() {
  let prevented = false;
  return {
    preventDefault: vi.fn(() => { prevented = true; }),
    get defaultPrevented() { return prevented; },
  };
}

function setup(options?: CloseGuardOptions) {
  vi.clearAllMocks();
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: { id: "main-frame" },
    isDestroyed: vi.fn(() => false),
  });
  const win = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: vi.fn(() => false),
  });
  const controller = registerCloseGuard(win as unknown as BrowserWindow, options);
  const ipcCall = mocks.on.mock.calls.find(([channel]) => channel === CLOSE_GUARD_CHANNEL);
  expect(ipcCall).toBeDefined();
  const syncListener = ipcCall![1] as (event: { sender: unknown; senderFrame: unknown }, payload: unknown) => void;
  const mainEvent: { sender: unknown; senderFrame: unknown } = { sender: webContents, senderFrame: webContents.mainFrame };
  const sync = (payload: unknown, event = mainEvent) => syncListener(event, payload);
  return { win, webContents, controller, sync, syncListener, mainEvent };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("buildCloseDialogOptions", () => {
  test("returns null when idle with no unsaved changes", () => {
    expect(buildCloseDialogOptions(0, false)).toBeNull();
  });

  test("builds AI-only, unsaved-only and merged prompts with cancel as default", () => {
    const aiOnly = buildCloseDialogOptions(2, false);
    expect(aiOnly).toMatchObject({
      type: "warning",
      title: "Flow",
      buttons: ["取消", "仍然关闭"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    expect(aiOnly?.message).toContain("2");
    expect(aiOnly?.detail).not.toContain("未保存");

    const unsavedOnly = buildCloseDialogOptions(0, true);
    expect(unsavedOnly).toMatchObject({
      type: "warning",
      title: "Flow",
      message: "有更改尚未保存",
      buttons: ["取消", "放弃更改"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });

    const merged = buildCloseDialogOptions(3, true);
    expect(merged).toMatchObject({
      type: "warning",
      title: "Flow",
      buttons: ["取消", "仍然关闭"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    expect(merged?.message).toContain("3");
    expect(merged?.message).toContain("未保存");
    expect(merged?.detail).toContain("AI 任务");
    expect(merged?.detail).toContain("未保存");
  });
});

describe("registerCloseGuard", () => {
  test("closes directly without dialog when idle and no unsaved changes", () => {
    const { win } = setup();
    const closeEvent = makeEvent();
    win.emit("close", closeEvent);

    expect(mocks.showMessageBoxSync).not.toHaveBeenCalled();
    expect(closeEvent.preventDefault).not.toHaveBeenCalled();
  });

  test("prompts when AI tasks are running: cancel keeps window open, confirm allows close", () => {
    const { win, sync } = setup();
    sync({ activeAiTasks: 2, hasUnsavedChanges: false });

    // Cancel keeps window and backend running.
    mocks.showMessageBoxSync.mockReturnValueOnce(0);
    const firstClose = makeEvent();
    win.emit("close", firstClose);
    expect(mocks.showMessageBoxSync).toHaveBeenCalledTimes(1);
    expect(mocks.showMessageBoxSync.mock.calls[0][1]).toMatchObject({
      buttons: ["取消", "仍然关闭"],
      defaultId: 0,
      cancelId: 0,
    });
    expect(mocks.showMessageBoxSync.mock.calls[0][1].message).toContain("2");
    expect(firstClose.preventDefault).toHaveBeenCalledOnce();

    // Confirm allows close cleanly.
    mocks.showMessageBoxSync.mockReturnValueOnce(1);
    const secondClose = makeEvent();
    win.emit("close", secondClose);
    expect(mocks.showMessageBoxSync).toHaveBeenCalledTimes(2);
    expect(secondClose.preventDefault).not.toHaveBeenCalled();
  });

  test("prompts on will-prevent-unload when only unsaved changes exist", () => {
    const { win, webContents, sync } = setup();
    sync({ activeAiTasks: 0, hasUnsavedChanges: true });

    // close event allows beforeunload to flush drafts first.
    const closeEvent = makeEvent();
    win.emit("close", closeEvent);
    expect(mocks.showMessageBoxSync).not.toHaveBeenCalled();
    expect(closeEvent.preventDefault).not.toHaveBeenCalled();

    // User clicks cancel on unsaved prompt: unload remains prevented.
    mocks.showMessageBoxSync.mockReturnValueOnce(0);
    const firstUnload = makeEvent();
    webContents.emit("will-prevent-unload", firstUnload);
    expect(mocks.showMessageBoxSync).toHaveBeenCalledTimes(1);
    expect(mocks.showMessageBoxSync.mock.calls[0][1]).toMatchObject({
      message: "有更改尚未保存",
      buttons: ["取消", "放弃更改"],
      defaultId: 0,
      cancelId: 0,
    });
    expect(firstUnload.preventDefault).not.toHaveBeenCalled();

    // User clicks discard changes: Electron cancels veto via preventDefault().
    mocks.showMessageBoxSync.mockReturnValueOnce(1);
    const secondUnload = makeEvent();
    webContents.emit("will-prevent-unload", secondUnload);
    expect(mocks.showMessageBoxSync).toHaveBeenCalledTimes(2);
    expect(secondUnload.preventDefault).toHaveBeenCalledOnce();
  });

  test("merges AI running and unsaved changes into a single dialog and prevents duplicate prompts", () => {
    const { win, webContents, sync } = setup();
    sync({ activeAiTasks: 3, hasUnsavedChanges: true });

    // First attempt: user cancels merged prompt.
    mocks.showMessageBoxSync.mockReturnValueOnce(0);
    const cancelledClose = makeEvent();
    win.emit("close", cancelledClose);
    expect(mocks.showMessageBoxSync).toHaveBeenCalledTimes(1);
    expect(mocks.showMessageBoxSync.mock.calls[0][1].message).toContain("3");
    expect(mocks.showMessageBoxSync.mock.calls[0][1].message).toContain("未保存");
    expect(cancelledClose.preventDefault).toHaveBeenCalledOnce();

    // Second attempt: user confirms close -> subsequent will-prevent-unload & close do not prompt again.
    mocks.showMessageBoxSync.mockReturnValueOnce(1);
    const confirmedClose = makeEvent();
    win.emit("close", confirmedClose);
    expect(mocks.showMessageBoxSync).toHaveBeenCalledTimes(2);
    expect(confirmedClose.preventDefault).not.toHaveBeenCalled();

    const followUpUnload = makeEvent();
    webContents.emit("will-prevent-unload", followUpUnload);
    expect(mocks.showMessageBoxSync).toHaveBeenCalledTimes(2);
    expect(followUpUnload.preventDefault).toHaveBeenCalledOnce();

    const repeatedClose = makeEvent();
    win.emit("close", repeatedClose);
    expect(mocks.showMessageBoxSync).toHaveBeenCalledTimes(2);
    expect(repeatedClose.preventDefault).not.toHaveBeenCalled();
  });

  test("prevents a second dialog if beforeunload vetoes after confirming AI-only close", () => {
    const { win, webContents, sync } = setup();
    sync({ activeAiTasks: 1, hasUnsavedChanges: false });

    mocks.showMessageBoxSync.mockReturnValueOnce(1);
    const closeEvent = makeEvent();
    win.emit("close", closeEvent);
    expect(closeEvent.preventDefault).not.toHaveBeenCalled();

    const unloadEvent = makeEvent();
    webContents.emit("will-prevent-unload", unloadEvent);
    expect(mocks.showMessageBoxSync).toHaveBeenCalledTimes(1);
    expect(unloadEvent.preventDefault).toHaveBeenCalledOnce();
  });

  test("shows merged dialog if will-prevent-unload fires while AI tasks are active and unconfirmed", () => {
    const { webContents, sync } = setup();
    sync({ activeAiTasks: 2, hasUnsavedChanges: false });

    mocks.showMessageBoxSync.mockReturnValueOnce(1);
    const unloadEvent = makeEvent();
    webContents.emit("will-prevent-unload", unloadEvent);
    expect(mocks.showMessageBoxSync).toHaveBeenCalledTimes(1);
    expect(mocks.showMessageBoxSync.mock.calls[0][1].message).toContain("2");
    expect(mocks.showMessageBoxSync.mock.calls[0][1].message).toContain("未保存");
    expect(unloadEvent.preventDefault).toHaveBeenCalledOnce();
  });

  test("skips all confirmation dialogs in smoke/E2E test mode", () => {
    const { win, webContents, sync } = setup({ skipConfirm: true });
    sync({ activeAiTasks: 4, hasUnsavedChanges: true });

    const closeEvent = makeEvent();
    win.emit("close", closeEvent);
    expect(mocks.showMessageBoxSync).not.toHaveBeenCalled();
    expect(closeEvent.preventDefault).not.toHaveBeenCalled();

    const unloadEvent = makeEvent();
    webContents.emit("will-prevent-unload", unloadEvent);
    expect(mocks.showMessageBoxSync).not.toHaveBeenCalled();
    expect(unloadEvent.preventDefault).toHaveBeenCalledOnce();
  });

  test("validates main window IPC sender/payload, resets on reload/crash, supports allowClose, and cleans up on closed", () => {
    const { win, webContents, controller, sync, syncListener, mainEvent } = setup();

    // Reject unauthorized senders/frames and malformed payloads.
    sync({ activeAiTasks: 5, hasUnsavedChanges: true }, { ...mainEvent, sender: {} });
    sync({ activeAiTasks: 5, hasUnsavedChanges: true }, { ...mainEvent, senderFrame: {} });
    for (const invalid of [null, undefined, "2", {}, { activeAiTasks: -1 }, { activeAiTasks: 1.5 },
      { activeAiTasks: Number.NaN }, { activeAiTasks: 2, hasUnsavedChanges: "true" }]) {
      sync(invalid);
    }
    expect(controller.getState()).toEqual({ activeAiTasks: 0, hasUnsavedChanges: false, confirmedClose: false });

    // Valid sync updates state; reload resets confirmed/running state.
    sync({ activeAiTasks: 2, hasUnsavedChanges: true });
    expect(controller.getState()).toEqual({ activeAiTasks: 2, hasUnsavedChanges: true, confirmedClose: false });

    webContents.emit("did-start-loading");
    expect(controller.getState()).toEqual({ activeAiTasks: 0, hasUnsavedChanges: false, confirmedClose: false });

    // Crash resets state as well.
    sync({ activeAiTasks: 1, hasUnsavedChanges: false });
    webContents.emit("render-process-gone");
    expect(controller.getState()).toEqual({ activeAiTasks: 0, hasUnsavedChanges: false, confirmedClose: false });

    // allowClose bypasses confirmation (e.g., confirmed update restart).
    sync({ activeAiTasks: 2, hasUnsavedChanges: true });
    controller.allowClose();
    const closeEvent = makeEvent();
    win.emit("close", closeEvent);
    expect(mocks.showMessageBoxSync).not.toHaveBeenCalled();
    expect(closeEvent.preventDefault).not.toHaveBeenCalled();

    // closed unregisters IPC listener.
    win.emit("closed");
    expect(mocks.off).toHaveBeenCalledWith(CLOSE_GUARD_CHANNEL, syncListener);
  });
});
