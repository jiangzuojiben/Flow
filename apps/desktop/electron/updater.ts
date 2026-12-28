import { app, ipcMain, type BrowserWindow } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { autoUpdater } from "electron-updater";
import type { AppUpdateState } from "../src/types/desktop.js";

function formatReleaseNotes(notes: unknown): string | undefined {
  if (typeof notes === "string") return notes.trim() || undefined;
  if (Array.isArray(notes)) {
    const joined = notes
      .map(item => (item && typeof item === "object" && "note" in item ? String(item.note ?? "") : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
    return joined || undefined;
  }
  return undefined;
}

export function registerAppUpdater(getMainWindow: () => BrowserWindow | null): void {
  const currentVersion = app.getVersion();
  const customFeedUrl = process.env.FLOW_UPDATE_FEED_URL?.trim();
  const updateConfigPath = app.isPackaged ? join(process.resourcesPath, "app-update.yml") : "";
  const supported = Boolean((app.isPackaged && existsSync(updateConfigPath)) || customFeedUrl);

  let state: AppUpdateState = supported
    ? {
        status: "idle",
        currentVersion,
        detail: "默认不自动联网检查，可随时手动检查更新。",
      }
    : {
        status: "unsupported",
        currentVersion,
        detail: app.isPackaged
          ? "当前为免安装便携版，请使用安装版或在 GitHub Releases 下载最新版本。"
          : "当前为开发运行模式，仅打包后的安装版本支持应用内更新。",
      };

  const emit = (patch: Partial<AppUpdateState>) => {
    state = { ...state, ...patch, currentVersion };
    const win = getMainWindow();
    if (win && !win.isDestroyed() && !win.webContents.isLoading()) {
      win.webContents.send("flow:updater-event", state);
    }
  };

  const isAuthorized = (event: Electron.IpcMainInvokeEvent) => {
    const win = getMainWindow();
    return Boolean(win && event.sender === win.webContents && event.senderFrame === event.sender.mainFrame);
  };

  if (supported) {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    if (customFeedUrl) {
      autoUpdater.setFeedURL({ provider: "generic", url: customFeedUrl });
    }

    autoUpdater.on("checking-for-update", () => {
      emit({ status: "checking", detail: "正在检查新版本…", error: undefined, progress: undefined });
    });
    autoUpdater.on("update-available", (info) => {
      emit({
        status: "available",
        availableVersion: info.version,
        releaseNotes: formatReleaseNotes(info.releaseNotes),
        detail: `发现新版本 v${info.version}`,
        error: undefined,
      });
    });
    autoUpdater.on("update-not-available", () => {
      emit({
        status: "not-available",
        availableVersion: undefined,
        releaseNotes: undefined,
        detail: `当前已是最新版本 (v${currentVersion})`,
        error: undefined,
      });
    });
    autoUpdater.on("download-progress", (progress) => {
      emit({
        status: "downloading",
        progress: Math.max(0, Math.min(100, Math.round(progress.percent))),
        detail: `正在下载更新… ${Math.round(progress.percent)}%`,
        error: undefined,
      });
    });
    autoUpdater.on("update-downloaded", (info) => {
      emit({
        status: "downloaded",
        availableVersion: info.version,
        progress: 100,
        detail: `v${info.version} 已下载就绪，重启后即可安装`,
        error: undefined,
      });
    });
    autoUpdater.on("error", (err) => {
      const message = err instanceof Error ? err.message : String(err);
      emit({
        status: "error",
        detail: "检查或下载更新失败",
        error: message,
      });
    });
  }

  ipcMain.handle("flow:get-app-version", () => currentVersion);
  ipcMain.handle("flow:updater-state", (event) => {
    if (!isAuthorized(event)) return state;
    return state;
  });
  ipcMain.handle("flow:updater-check", async (event) => {
    if (!isAuthorized(event) || !supported) return state;
    if (state.status === "checking" || state.status === "downloading") return state;
    try {
      await autoUpdater.checkForUpdates();
    } catch (err) {
      emit({
        status: "error",
        detail: "检查更新失败",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return state;
  });
  ipcMain.handle("flow:updater-download", async (event) => {
    if (!isAuthorized(event) || !supported) return state;
    if (state.status !== "available" && state.status !== "error") return state;
    emit({ status: "downloading", progress: 0, detail: "正在准备下载更新…", error: undefined });
    try {
      await autoUpdater.downloadUpdate();
    } catch (err) {
      emit({
        status: "error",
        detail: "下载更新失败",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return state;
  });
  ipcMain.handle("flow:updater-install", (event) => {
    if (!isAuthorized(event) || !supported || state.status !== "downloaded") return false;
    setImmediate(() => autoUpdater.quitAndInstall(false, true));
    return true;
  });
}
