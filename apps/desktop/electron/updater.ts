import { app, dialog, ipcMain, net, shell, type BrowserWindow } from "electron";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, existsSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { autoUpdater, CancellationToken, type Logger, type UpdateInfo } from "electron-updater";
import type { AppUpdatePreferences, AppUpdateState } from "../src/types/desktop.js";

const repository = "jiangzuojiben/Flow";
const releases = `https://github.com/${repository}/releases`;
const versionPattern = /^\d+\.\d+\.\d+(?:-(alpha|beta|rc)\.\d+)?$/;
const startupDelay = 12_000;
const requestTimeoutMs = 20_000;
const maxLogBytes = 1024 * 1024;

function formatError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as Error & { cause?: unknown }).cause;
  if (!cause) return error.message;
  const details: string[] = [];
  if (typeof cause === "object" && cause !== null) {
    const code = "code" in cause && typeof (cause as { code?: unknown }).code === "string"
      ? (cause as { code: string }).code : undefined;
    const message = cause instanceof Error
      ? cause.message
      : "message" in cause && typeof (cause as { message?: unknown }).message === "string"
        ? (cause as { message: string }).message : undefined;
    if (code) details.push(code);
    if (message && message !== error.message && message !== code) details.push(message);
  } else if (typeof cause === "string" && cause !== error.message) {
    details.push(cause);
  }
  return details.length ? `${error.message} (${details.join(": ")})` : error.message;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

function createFileLogger(logPath: string): Logger {
  try {
    if (existsSync(logPath) && statSync(logPath).size > maxLogBytes) truncateSync(logPath, 0);
  } catch { /* best-effort rotation */ }
  const write = (level: string, message?: unknown) => {
    const text = message instanceof Error ? (message.stack || formatError(message)) : String(message ?? "");
    try {
      appendFileSync(logPath, `[${new Date().toISOString()}] [${level}] ${text}\n`, "utf8");
    } catch { /* logging must never break updates */ }
  };
  return {
    info: message => write("INFO", message),
    warn: message => write("WARN", message),
    error: message => write("ERROR", message),
    debug: message => write("DEBUG", message),
  };
}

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

class HttpStatusError extends Error {
  constructor(readonly status: number, url: string) {
    super(`获取 ${url} 失败 (HTTP ${status})`);
  }
}

async function request(url: string, options?: {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  retries?: number;
}) {
  const retries = options?.retries ?? 2;
  const useNetFetch = typeof net?.fetch === "function";
  const headers: Record<string, string> = {
    "User-Agent": `Flow/${app.getVersion()}`,
    ...options?.headers,
  };
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (options?.signal?.aborted) throw options.signal.reason ?? new Error("请求已取消");
    const timeout = AbortSignal.timeout(requestTimeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      const response = useNetFetch
        ? await net.fetch(url, { headers, signal, bypassCustomProtocolHandlers: true })
        : await fetch(url, { headers, signal });
      if (!response.ok) {
        const err = new HttpStatusError(response.status, url);
        if (response.status >= 500 && attempt < retries) {
          lastError = err;
          await new Promise(resolve => setTimeout(resolve, 600 * (attempt + 1)));
          continue;
        }
        throw err;
      }
      return response;
    } catch (error) {
      if (options?.signal?.aborted || (error instanceof HttpStatusError && error.status < 500)) throw error;
      lastError = error;
      if (attempt < retries) {
        await new Promise(resolve => setTimeout(resolve, 600 * (attempt + 1)));
      }
    }
  }
  throw lastError;
}

type Release = { tag_name: string; body: string; prerelease: boolean; draft: boolean; assets: { name: string }[] };

async function githubRelease(pre: boolean) {
  // Use the original Markdown body, including the Chinese sections, for both packages.
  const response = await request(`https://api.github.com/repos/${repository}/releases${pre ? "" : "/latest"}`, {
    headers: { Accept: "application/vnd.github+json" },
  });
  const data = await response.json();
  const entries: Release[] = Array.isArray(data) ? data : [data];
  return entries.find(item => {
    const version = item.tag_name?.replace(/^v/, "");
    return !item.draft && item.tag_name === "v" + version && versionPattern.test(version)
      && (pre || (!item.prerelease && !version.includes("-"))) && autoUpdater.currentVersion.compare(version) < 0;
  });
}

async function latestStableFromYaml(): Promise<string | undefined> {
  // Fallback when api.github.com hits rate limit (60/hr unauthenticated) or transient API outage.
  const response = await request(`${releases}/latest/download/latest.yml`);
  const text = await response.text();
  const match = /^version:\s*["']?([^\s"']+)["']?\s*$/m.exec(text);
  const version = match?.[1];
  if (!version || !versionPattern.test(version) || version.includes("-")) return;
  return autoUpdater.currentVersion.compare(version) < 0 ? version : undefined;
}

type Candidate = { version: string; releaseNotes?: string; feed: string; info?: UpdateInfo };

async function findUpdate(pre: boolean, checkOnly: boolean, customFeed?: string, log?: Logger | null): Promise<Candidate | undefined> {
  let release: Release | undefined;
  let fallbackVersion: string | undefined;
  if (!customFeed) {
    try {
      release = await githubRelease(pre);
    } catch (error) {
      if (pre) throw error;
      log?.warn(`GitHub API check failed (${formatError(error)}), falling back to latest.yml`);
      fallbackVersion = await latestStableFromYaml();
    }
  }
  const version = release?.tag_name.slice(1) ?? fallbackVersion;
  if (!version && !customFeed) return;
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
    autoUpdater.setFeedURL({ provider: "generic", url: feed.href, channel: "latest", useMultipleRangeRequest: false });
    result = await autoUpdater.checkForUpdates();
  }
  if (!result) throw new Error("当前环境无法检查更新。");
  const info = result.updateInfo;
  if (!versionPattern.test(info.version) || (version && info.version !== version)) throw new Error("更新元数据与发布版本不符。");
  if (!result.isUpdateAvailable || (!pre && info.version.includes("-"))) return;
  return { version: info.version, releaseNotes: releaseNotes || formatReleaseNotes(info.releaseNotes), feed: feed.href, info };
}

async function installerChecksum(candidate: Candidate, signal?: AbortSignal) {
  const name = `Flow-Setup-${candidate.version}.exe`;
  const files = candidate.info?.files?.filter(file => file.url.toLowerCase().endsWith(".exe"));
  if (files?.length !== 1 || files[0].url !== name || !files[0].sha512) throw new Error("NSIS 安装包元数据无效。");
  const manifest = await (await request(new URL("SHA256SUMS.txt", candidate.feed).href, { signal })).text();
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

function isCancelledError(error: unknown, cancelToken?: CancellationToken, abort?: AbortController): boolean {
  if (abort?.signal.aborted || cancelToken?.cancelled) return true;
  return error instanceof Error && (error.name === "CancellationError" || error.name === "AbortError");
}

export function registerAppUpdater(getMainWindow: () => BrowserWindow | null, stopManagedServer: () => Promise<void>): void {
  const currentVersion = app.getVersion();
  const customFeed = process.env.FLOW_UPDATE_FEED_URL?.trim();
  const supported = app.isPackaged || Boolean(customFeed);
  // ZIP and NSIS share the packaged resources, but only NSIS creates the uninstaller.
  const checkOnly = !app.isPackaged || !existsSync(join(process.resourcesPath, "app-update.yml"))
    || !existsSync(join(dirname(app.getPath("exe")), "Uninstall Flow.exe"));
  const userData = app.getPath("userData");
  const path = join(userData, "update-preferences.json");
  let state: AppUpdateState = {
    status: supported ? "idle" : "unsupported", currentVersion, checkOnly, preferences: readPreferences(path),
    detail: !supported ? "开发模式未配置更新源。" : checkOnly ? "仅检查版本，请前往 GitHub Releases 下载。" : "发现新版本时仅提醒。",
  };
  let candidate: Candidate | undefined;
  let installer: Installer | undefined;
  let downloadCancel: CancellationToken | undefined;
  let downloadAbort: AbortController | undefined;
  const emit = (patch: Partial<AppUpdateState>) => {
    state = { ...state, ...patch };
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send("flow:updater-event", state);
  };
  const fail = (detail: string, error: unknown) => {
    const formatted = formatError(error);
    autoUpdater.logger?.error(`${detail}: ${formatted}`);
    emit({ status: "error", detail, error: formatted, progress: undefined });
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
    if (autoUpdater.logger !== null) {
      autoUpdater.logger = createFileLogger(join(userData, "updater.log"));
    }
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.forceDevUpdateConfig = !!customFeed && !app.isPackaged;
    autoUpdater.disableWebInstaller = true;
    // Keep electron-updater's blockmap/full download, SHA-512 and any configured publisher checks.
    autoUpdater.disableDifferentialDownload = false;
    autoUpdater.on("download-progress", ({ percent, bytesPerSecond, transferred, total }) => {
      if (state.status !== "downloading") return;
      const progress = Math.max(0, Math.min(100, Math.round(percent)));
      const stats: string[] = [];
      if (Number.isFinite(bytesPerSecond) && bytesPerSecond > 0) stats.push(`${formatBytes(bytesPerSecond)}/s`);
      if (Number.isFinite(total) && total > 0 && Number.isFinite(transferred) && transferred >= 0) {
        stats.push(`${formatBytes(Math.min(transferred, total))} / ${formatBytes(total)}`);
      }
      emit({
        progress,
        detail: stats.length ? `正在下载更新… ${progress}% · ${stats.join(" · ")}` : `正在下载更新… ${progress}%`,
      });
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
      const update = await findUpdate(state.preferences.channel === "prerelease", checkOnly, customFeed, autoUpdater.logger);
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
  ipcMain.handle("flow:updater-cancel", event => {
    if (!authorized(event) || state.status !== "downloading" || !candidate) return state;
    autoUpdater.logger?.info(`User cancelled download for v${candidate.version}`);
    downloadAbort?.abort();
    downloadCancel?.cancel();
    emit({ status: "available", progress: undefined, error: undefined, detail: `已取消下载，可重新下载 v${candidate.version}` });
    return state;
  });
  ipcMain.handle("flow:updater-download", async event => {
    if (!authorized(event) || checkOnly || !candidate || (state.status !== "available" && state.status !== "error")) return state;
    const target = candidate;
    const cancelToken = new CancellationToken();
    const abort = new AbortController();
    downloadCancel = cancelToken;
    downloadAbort = abort;
    emit({ status: "downloading", progress: 0, error: undefined, detail: "正在准备下载更新…" });
    try {
      const { name, digest } = await installerChecksum(target, abort.signal);
      if (abort.signal.aborted || cancelToken.cancelled) return state;
      const [file] = await autoUpdater.downloadUpdate(cancelToken);
      if (abort.signal.aborted || cancelToken.cancelled) return state;
      if (!file || basename(file) !== name) throw new Error("下载文件与发布清单不符。");
      emit({ progress: 100, detail: "正在校验安装包…" });
      await verifyInstaller({ path: file, digest });
      if (abort.signal.aborted || cancelToken.cancelled) return state;
      installer = { path: file, digest };
      emit({ status: "downloaded", detail: `v${target.version} 已通过 SHA-256 校验，重启后即可安装。` });
    } catch (error) {
      if (isCancelledError(error, cancelToken, abort)) {
        if ((state.status as AppUpdateState["status"]) === "downloading") {
          emit({ status: "available", progress: undefined, error: undefined, detail: `已取消下载，可重新下载 v${target.version}` });
        }
      } else {
        fail("下载或校验更新失败", error);
      }
    } finally {
      if (downloadCancel === cancelToken) downloadCancel = undefined;
      if (downloadAbort === abort) downloadAbort = undefined;
    }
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
