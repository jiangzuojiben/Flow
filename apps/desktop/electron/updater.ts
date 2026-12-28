import { app, dialog, ipcMain, shell, type BrowserWindow } from "electron";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { autoUpdater, type UpdateInfo } from "electron-updater";
import type { AppUpdatePreferences, AppUpdateState } from "../src/types/desktop.js";

const repository = "jiangzuojiben/Flow";
const releases = `https://github.com/${repository}/releases`;
const versionPattern = /^\d+\.\d+\.\d+(?:-(alpha|beta|rc)\.\d+)?$/;
const startupDelay = 12_000;

function readPreferences(path: string): AppUpdatePreferences {
  const defaults: AppUpdatePreferences = { autoCheck: true, channel: "stable", skippedVersion: null };
  try {
    const prefs = JSON.parse(readFileSync(path, "utf8"));
    return {
      autoCheck: prefs.autoCheck !== false,
      channel: prefs.channel === "prerelease" ? "prerelease" : "stable",
      skippedVersion: typeof prefs.skippedVersion === "string" && versionPattern.test(prefs.skippedVersion)
        ? prefs.skippedVersion : null,
    };
  } catch { return defaults; }
}

function formatReleaseNotes(notes: unknown): string | undefined {
  if (typeof notes === "string") return notes.trim() || undefined;
  if (Array.isArray(notes)) return notes.map(item => item?.note).filter(Boolean).join("\n\n").trim() || undefined;
}

async function request(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`获取 ${url} 失败 (HTTP ${response.status})`);
  return response;
}

type Release = { tag_name: string; body: string; prerelease: boolean; draft: boolean; assets: { name: string }[] };

async function githubRelease(pre: boolean) {
  // Use the original Markdown body, including the Chinese sections, for both packages.
  const response = await request(`https://api.github.com/repos/${repository}/releases${pre ? "" : "/latest"}`);
  const data = await response.json();
  const entries: Release[] = Array.isArray(data) ? data : [data];
  return entries.find(item => {
    const version = item.tag_name?.replace(/^v/, "");
    return !item.draft && item.tag_name === "v" + version && versionPattern.test(version)
      && (pre || (!item.prerelease && !version.includes("-"))) && autoUpdater.currentVersion.compare(version) < 0;
  });
}

type Candidate = { version: string; releaseNotes?: string; feed: string; info?: UpdateInfo };

async function findUpdate(pre: boolean, checkOnly: boolean, customFeed?: string): Promise<Candidate | undefined> {
  const release = customFeed ? undefined : await githubRelease(pre);
  if (!release && !customFeed) return;
  const version = release?.tag_name.slice(1);
  const feed = new URL(customFeed || `${releases}/download/v${version}/`);
  if (feed.protocol !== "https:" && !(feed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(feed.hostname))) {
    throw new Error("更新源必须使用 HTTPS 或本机测试地址。");
  }
  if (!feed.pathname.endsWith("/")) feed.pathname += "/";
  const releaseNotes = formatReleaseNotes(release?.body);
  if (checkOnly && version) return { version, releaseNotes, feed: feed.href };

  // Pin metadata, blockmaps, installer and checksums to the same release directory.
  const prefix = version?.match(versionPattern)?.[1];
  const channel = release
    ? (prefix && release.assets.some(file => file.name === prefix + ".yml") ? prefix : "latest")
    : (pre ? "beta" : "latest");
  autoUpdater.allowPrerelease = pre;
  autoUpdater.allowDowngrade = false;
  autoUpdater.setFeedURL({ provider: "generic", url: feed.href, channel, useMultipleRangeRequest: false });
  let result;
  try {
    result = await autoUpdater.checkForUpdates();
  } catch (error) {
    if (release || !pre || (error as NodeJS.ErrnoException).code !== "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND") throw error;
    autoUpdater.setFeedURL({ provider: "generic", url: feed.href, channel: "latest" });
    result = await autoUpdater.checkForUpdates();
  }
  if (!result) throw new Error("当前环境无法检查更新。");
  const info = result.updateInfo;
  if (!versionPattern.test(info.version) || (version && info.version !== version)) throw new Error("更新元数据与发布版本不符。");
  if (!result.isUpdateAvailable || (!pre && info.version.includes("-"))) return;
  return { version: info.version, releaseNotes: releaseNotes || formatReleaseNotes(info.releaseNotes), feed: feed.href, info };
}

async function installerChecksum(candidate: Candidate) {
  const name = `Flow-Setup-${candidate.version}.exe`;
  const files = candidate.info?.files?.filter(file => file.url.toLowerCase().endsWith(".exe"));
  if (files?.length !== 1 || files[0].url !== name || !files[0].sha512) throw new Error("NSIS 安装包元数据无效。");
  const manifest = await (await request(new URL("SHA256SUMS.txt", candidate.feed).href)).text();
  const matches = manifest.split(/\r?\n/).map(line => /^([a-f\d]{64})\s+\*?(.+)$/i.exec(line.trim()))
    .filter(match => match?.[2] === name);
  if (matches.length !== 1) throw new Error(`SHA256SUMS.txt 中缺少唯一的 ${name} 校验值。`);
  return { name, digest: matches[0]![1].toLowerCase() };
}

type Installer = { path: string; digest: string };

async function verifyInstaller({ path, digest }: Installer) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest("hex") !== digest) throw new Error("安装包 SHA-256 校验失败，已阻止安装。");
}

export function registerAppUpdater(getMainWindow: () => BrowserWindow | null, stopManagedServer: () => Promise<void>): void {
  const currentVersion = app.getVersion();
  const customFeed = process.env.FLOW_UPDATE_FEED_URL?.trim();
  const supported = app.isPackaged || Boolean(customFeed);
  // ZIP and NSIS share the packaged resources, but only NSIS creates the uninstaller.
  const checkOnly = !app.isPackaged || !existsSync(join(process.resourcesPath, "app-update.yml"))
    || !existsSync(join(dirname(app.getPath("exe")), "Uninstall Flow.exe"));
  const path = join(app.getPath("userData"), "update-preferences.json");
  let state: AppUpdateState = {
    status: supported ? "idle" : "unsupported", currentVersion, checkOnly, preferences: readPreferences(path),
    detail: !supported ? "开发模式未配置更新源。" : checkOnly ? "仅检查版本，请前往 GitHub Releases 下载。" : "发现新版本时仅提醒。",
  };
  let candidate: Candidate | undefined;
  let installer: Installer | undefined;
  const emit = (patch: Partial<AppUpdateState>) => {
    state = { ...state, ...patch };
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send("flow:updater-event", state);
  };
  const fail = (detail: string, error: unknown) => {
    emit({ status: "error", detail, error: error instanceof Error ? error.message : String(error), progress: undefined });
  };
  const authorized = (event: Electron.IpcMainInvokeEvent) => {
    const win = getMainWindow();
    return win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === event.sender.mainFrame;
  };
  const busy = () => ["checking", "downloading", "installing"].includes(state.status);
  const reset = () => {
    candidate = undefined;
    installer = undefined;
    return { availableVersion: undefined, releaseNotes: undefined, progress: undefined, error: undefined };
  };

  if (supported) {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.forceDevUpdateConfig = !!customFeed && !app.isPackaged;
    autoUpdater.disableWebInstaller = true;
    // Keep electron-updater's blockmap/full download, SHA-512 and any configured publisher checks.
    autoUpdater.disableDifferentialDownload = false;
    autoUpdater.on("download-progress", ({ percent }) => {
      if (state.status !== "downloading") return;
      const progress = Math.max(0, Math.min(100, Math.round(percent)));
      emit({ progress, detail: `正在下载更新… ${progress}%` });
    });
    autoUpdater.on("error", error => {
      // Check and download errors are handled by their promises. Installation errors are events.
      if (state.status === "installing") fail("启动安装程序失败", error);
    });
  }

  async function check(automatic = false) {
    if (!supported || busy() || state.status === "downloaded") return state;
    emit({ ...reset(), status: "checking", detail: "正在检查新版本…" });
    try {
      const update = await findUpdate(state.preferences.channel === "prerelease", checkOnly, customFeed);
      if (!update) {
        emit({ status: "not-available", detail: "当前通道暂无新版本。" });
      } else if (automatic && state.preferences.skippedVersion === update.version) {
        emit({ status: "idle", detail: `已跳过 v${update.version}，可手动检查。` });
      } else {
        candidate = update;
        emit({ status: "available", availableVersion: update.version, releaseNotes: update.releaseNotes,
          detail: `发现新版本 v${update.version}` });
      }
    } catch (error) { fail("检查更新失败", error); }
    return state;
  }

  if (supported && state.preferences.autoCheck) {
    setTimeout(() => {
      if (state.status === "idle" && state.preferences.autoCheck) void check(true);
    }, startupDelay).unref();
  }

  ipcMain.handle("flow:get-app-version", () => currentVersion);
  ipcMain.handle("flow:updater-state", event => authorized(event) ? state : undefined);
  ipcMain.handle("flow:updater-check", event => authorized(event) ? check() : undefined);
  ipcMain.handle("flow:updater-preferences", (event, patch: Partial<AppUpdatePreferences>) => {
    if (!authorized(event) || !supported || !patch) return;
    const prefs = { ...state.preferences };
    if (typeof patch.autoCheck === "boolean") prefs.autoCheck = patch.autoCheck;
    if (!busy() && (patch.channel === "stable" || patch.channel === "prerelease")) prefs.channel = patch.channel;
    const skip = state.status === "available" && !!candidate && patch.skippedVersion === candidate.version;
    if (skip && candidate) prefs.skippedVersion = candidate.version;
    if (patch.skippedVersion === null) prefs.skippedVersion = null;
    try {
      writeFileSync(path, JSON.stringify(prefs));
    } catch {
      emit({ error: "无法保存更新偏好，请检查用户目录权限。" });
      return state;
    }
    if (skip || prefs.channel !== state.preferences.channel) {
      emit({ ...reset(), preferences: prefs, status: "idle",
        detail: skip ? `已跳过 v${prefs.skippedVersion}。` : "更新通道已切换，可重新检查。" });
    } else if (state.status === "idle" && state.preferences.skippedVersion && !prefs.skippedVersion) {
      emit({ preferences: prefs, detail: "已恢复版本提醒，可重新检查。" });
    } else emit({ preferences: prefs });
    return state;
  });
  ipcMain.handle("flow:updater-release", async event => {
    if (authorized(event) && candidate) await shell.openExternal(`${releases}/tag/v${candidate.version}`);
  });
  ipcMain.handle("flow:updater-download", async event => {
    if (!authorized(event) || checkOnly || state.status !== "available" || !candidate) return state;
    emit({ status: "downloading", progress: 0, detail: "正在准备下载更新…" });
    try {
      const { name, digest } = await installerChecksum(candidate);
      const [file] = await autoUpdater.downloadUpdate();
      if (!file || basename(file) !== name) throw new Error("下载文件与发布清单不符。");
      emit({ progress: 100, detail: "正在校验安装包…" });
      await verifyInstaller({ path: file, digest });
      installer = { path: file, digest };
      emit({ status: "downloaded", detail: `v${candidate.version} 已通过 SHA-256 校验，重启后即可安装。` });
    } catch (error) { fail("下载或校验更新失败", error); }
    return state;
  });
  ipcMain.handle("flow:updater-install", async (event, runningTasks: number) => {
    const win = getMainWindow();
    if (!authorized(event) || !win || state.status !== "downloaded" || !installer) return false;
    const count = Number.isSafeInteger(runningTasks) && runningTasks > 0 ? `当前有 ${runningTasks} 项任务在运行。\n` : "";
    if (dialog.showMessageBoxSync(win, {
      type: "warning", title: "Flow 更新", message: `重启并安装 v${state.availableVersion}？`,
      detail: count + "重启会停止 Flow 管理的本地服务，运行中的智能体、终端和工作流可能中断。请先保存工作。",
      buttons: ["取消", "重启并安装"], cancelId: 0, defaultId: 0, noLink: true,
    }) !== 1) return false;
    emit({ status: "installing", detail: "正在复核安装包并停止本地运行时…" });
    try {
      await verifyInstaller(installer);
      await stopManagedServer();
      autoUpdater.quitAndInstall(false, true);
      return true;
    } catch (error) {
      fail("重启安装失败", error);
      return false;
    }
  });
}
