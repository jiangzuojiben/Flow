import { dialog, ipcMain, type BrowserWindow, type Event, type IpcMainEvent, type MessageBoxSyncOptions } from "electron";
import type { CloseGuardState } from "../src/types/desktop.js";

export const CLOSE_GUARD_CHANNEL = "flow:close-guard-state";

export interface CloseGuardOptions {
  skipConfirm?: boolean;
}

export interface CloseGuardController {
  allowClose: () => void;
  getState: () => Readonly<{ activeAiTasks: number; hasUnsavedChanges: boolean; confirmedClose: boolean }>;
}

function parseCloseGuardState(raw: unknown): Required<CloseGuardState> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { activeAiTasks, hasUnsavedChanges } = raw as Record<string, unknown>;
  if (typeof activeAiTasks !== "number" || !Number.isSafeInteger(activeAiTasks) || activeAiTasks < 0) {
    return undefined;
  }
  if (hasUnsavedChanges !== undefined && typeof hasUnsavedChanges !== "boolean") {
    return undefined;
  }
  return {
    activeAiTasks,
    hasUnsavedChanges: hasUnsavedChanges === true,
  };
}

export function buildCloseDialogOptions(
  activeAiTasks: number,
  hasUnsavedChanges: boolean
): MessageBoxSyncOptions | null {
  const hasRunningAi = activeAiTasks > 0;
  if (!hasRunningAi && !hasUnsavedChanges) return null;

  if (hasRunningAi && hasUnsavedChanges) {
    return {
      type: "warning",
      title: "Flow",
      message: `当前有 ${activeAiTasks} 个 AI 任务正在运行，且有更改尚未保存`,
      detail: "关闭 Flow 会停止本地运行时并中断正在进行的 AI 任务，同时可能丢失未保存的草稿、附件、文件或工作流修改，或中断草稿清理。",
      buttons: ["取消", "仍然关闭"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
  }

  if (hasRunningAi) {
    return {
      type: "warning",
      title: "Flow",
      message: `当前有 ${activeAiTasks} 个 AI 任务正在运行，确定关闭 Flow？`,
      detail: "关闭 Flow 会停止本地运行时并中断正在进行的 AI 任务。",
      buttons: ["取消", "仍然关闭"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
  }

  return {
    type: "warning",
    title: "Flow",
    message: "有更改尚未保存",
    detail: "继续操作可能丢失未保存的草稿、附件、文件或工作流修改，或中断草稿清理。",
    buttons: ["取消", "放弃更改"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

export function registerCloseGuard(
  win: BrowserWindow,
  options: CloseGuardOptions = {}
): CloseGuardController {
  const skipConfirm = options.skipConfirm === true;
  const webContents = win.webContents;
  let activeAiTasks = 0;
  let hasUnsavedChanges = false;
  let confirmedClose = false;

  const reset = () => {
    activeAiTasks = 0;
    hasUnsavedChanges = false;
    confirmedClose = false;
  };

  const onSync = (event: IpcMainEvent, raw: unknown) => {
    if (win.isDestroyed() || event.sender !== webContents || event.senderFrame !== webContents.mainFrame) {
      return;
    }
    const parsed = parseCloseGuardState(raw);
    if (!parsed) return;
    activeAiTasks = parsed.activeAiTasks;
    hasUnsavedChanges = parsed.hasUnsavedChanges;
  };

  const onClose = (event: Event) => {
    if (skipConfirm || confirmedClose || win.isDestroyed()) return;
    if (activeAiTasks <= 0) return;
    const dialogOptions = buildCloseDialogOptions(activeAiTasks, hasUnsavedChanges);
    if (!dialogOptions) return;
    if (dialog.showMessageBoxSync(win, dialogOptions) === 1) {
      confirmedClose = true;
      return;
    }
    event.preventDefault();
  };

  const onWillPreventUnload = (event: Event) => {
    // Electron proceeds with the close/unload when the veto is cancelled via preventDefault().
    if (skipConfirm || confirmedClose || win.isDestroyed()) {
      event.preventDefault();
      return;
    }
    const dialogOptions = buildCloseDialogOptions(activeAiTasks, true);
    if (!dialogOptions || dialog.showMessageBoxSync(win, dialogOptions) === 1) {
      confirmedClose = true;
      event.preventDefault();
    }
  };

  ipcMain.on(CLOSE_GUARD_CHANNEL, onSync);
  win.on("close", onClose);
  webContents.on("will-prevent-unload", onWillPreventUnload);
  webContents.on("did-start-loading", reset);
  webContents.on("render-process-gone", reset);
  win.once("closed", () => {
    ipcMain.off(CLOSE_GUARD_CHANNEL, onSync);
  });

  return {
    allowClose: () => {
      confirmedClose = true;
    },
    getState: () => ({ activeAiTasks, hasUnsavedChanges, confirmedClose }),
  };
}
