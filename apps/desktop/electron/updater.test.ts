import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { NsisUpdater } from "electron-updater";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerAppUpdater } from "./updater.js";

const mocks = vi.hoisted(() => ({
  handle: vi.fn(), confirm: vi.fn(), open: vi.fn(), root: "", packaged: true,
  netFetch: undefined as typeof fetch | undefined,
  updater: undefined as NsisUpdater | undefined,
}));
vi.mock("electron", () => ({
  app: {
    get isPackaged() { return mocks.packaged; },
    getVersion: () => "0.1.1",
    getPath: (key: string) => key === "exe" ? join(mocks.root, "Flow.exe") : mocks.root,
  },
  ipcMain: { handle: mocks.handle },
  dialog: { showMessageBoxSync: mocks.confirm },
  shell: { openExternal: mocks.open },
  net: { get fetch() { return mocks.netFetch; } },
}));
vi.mock("electron-updater", async importOriginal => {
  const { NsisUpdater, CancellationToken } = await importOriginal<typeof import("electron-updater")>();
  return { NsisUpdater, CancellationToken, get autoUpdater() { return mocks.updater; } };
});

const originalResources = process.resourcesPath;
const feed = "http://127.0.0.1:17321/releases";
const filename = "Flow-Setup-0.2.0.exe";
const digest = createHash("sha256").update("installer").digest("hex");
const metadata = (version = "0.2.0") => `version: ${version}
files:
  - url: Flow-Setup-${version}.exe
    sha512: mock
releaseNotes: |
  ## 新功能
  - 支持更新
`;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubEnv("FLOW_UPDATE_FEED_URL", feed);
  mocks.root = mkdtempSync(join(tmpdir(), "flow-updater-"));
  Object.assign(process, { resourcesPath: mocks.root });
  mocks.packaged = true;
  mocks.netFetch = undefined;
  mocks.confirm.mockReturnValue(1);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(`${digest}  ${filename}\r\n`)));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  Object.assign(process, { resourcesPath: originalResources });
  rmSync(mocks.root, { recursive: true, force: true });
});

function setup(portable = false) {
  const appUpdateConfigPath = join(mocks.root, "app-update.yml");
  writeFileSync(appUpdateConfigPath, "updaterCacheDirName: flow-test");
  if (!portable) writeFileSync(join(mocks.root, "Uninstall Flow.exe"), "");
  const file = join(mocks.root, filename);
  writeFileSync(file, "installer");
  // Exercise the real Windows generic provider, YAML parser and SemVer checks without live network or installer execution.
  const updater = new NsisUpdater(null, {
    version: "0.1.1", name: "Flow", isPackaged: mocks.packaged, appUpdateConfigPath,
    userDataPath: mocks.root, baseCachePath: mocks.root, whenReady: async () => {},
    quit: vi.fn(), relaunch: vi.fn(), onQuit: vi.fn(),
  });
  updater.logger = null;
  const request = vi.fn(async (_options: { path: string }) => metadata());
  Object.assign(updater, { httpExecutor: { request }, _testOnlyOptions: { platform: "win32" } });
  mocks.updater = updater;
  const download = vi.spyOn(updater, "downloadUpdate").mockImplementation(async () => {
    updater.emit("download-progress", { percent: 52, bytesPerSecond: 1, transferred: 52, total: 100, delta: 52 });
    return [file];
  });
  const install = vi.spyOn(updater, "quitAndInstall").mockImplementation(() => {});
  const stop = vi.fn(async () => {});
  const webContents = { mainFrame: {}, send: vi.fn() };
  const win = { webContents, isDestroyed: () => false } as unknown as BrowserWindow;
  mocks.handle.mockClear();
  registerAppUpdater(() => win, stop);
  const handlers = new Map(mocks.handle.mock.calls.map(([name, callback]) => [name, callback]));
  const invoke = (key: string, arg?: unknown, frame = webContents.mainFrame) =>
    handlers.get("flow:updater-" + key)({ sender: webContents, senderFrame: frame }, arg);
  return { invoke, updater, request, download, install, stop, file, send: webContents.send };
}

it("delays the default check, persists skips, and never downloads or installs on quit", async () => {
  const { invoke, request, updater, download } = setup();
  expect(invoke("state").preferences).toEqual({ autoCheck: true, channel: "stable", skippedVersion: null });
  expect(updater.autoDownload).toBe(false);
  expect(updater.autoInstallOnAppQuit).toBe(false);
  expect(updater.disableDifferentialDownload).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(request).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(15_000);
  await vi.waitFor(() => expect(invoke("state").status).toBe("available"));
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0][0]).toMatchObject({
    hostname: "127.0.0.1", port: "17321", path: expect.stringMatching(/^\/releases\/latest\.yml(?:\?|$)/),
  });
  expect(invoke("state").releaseNotes).toContain("新功能");
  expect(download).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  invoke("preferences", { skippedVersion: "0.2.0" });
  expect(invoke("state").availableVersion).toBeUndefined();
  const restarted = setup();
  await vi.advanceTimersByTimeAsync(15_000);
  await vi.waitFor(() => expect(restarted.invoke("state").detail).toContain("已跳过"));
  expect(restarted.invoke("state").status).toBe("idle");
  expect((await restarted.invoke("check")).status).toBe("available");
});

it("honors startup opt-out, filters prereleases and resets stale downloads on channel change", async () => {
  const { invoke, request, download } = setup();
  invoke("preferences", { autoCheck: false });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValue(metadata("0.3.0-beta.1"));
  expect((await invoke("check")).status).toBe("not-available");
  invoke("preferences", { channel: "prerelease" });
  expect((await invoke("check")).availableVersion).toBe("0.3.0-beta.1");
  expect(request.mock.lastCall?.[0].path).toContain("/beta.yml");
  invoke("preferences", { channel: "stable" });
  await invoke("download");
  expect(download).not.toHaveBeenCalled();
  expect(setup().invoke("state").preferences.autoCheck).toBe(false);
});

it("checks a ZIP with bundled update config via GitHub and opens only the selected release", async () => {
  vi.stubEnv("FLOW_UPDATE_FEED_URL", "");
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ tag_name: "v0.2.0", body: "### 修复", html_url: "file:///bad" }));
  const { invoke, request, download } = setup(true);
  expect(await invoke("check")).toMatchObject({ status: "available", checkOnly: true, releaseNotes: "### 修复" });
  await invoke("download");
  expect(request).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  await invoke("release", undefined, {});
  expect(mocks.open).not.toHaveBeenCalled();
  await invoke("release");
  expect(mocks.open).toHaveBeenCalledWith("https://github.com/jiangzuojiben/Flow/releases/tag/v0.2.0");
});

it("pins a GitHub pre-release to the published rc metadata and original Chinese notes", async () => {
  vi.stubEnv("FLOW_UPDATE_FEED_URL", "");
  vi.mocked(fetch).mockResolvedValueOnce(Response.json([
    { tag_name: "v0.4.0", draft: true },
    { tag_name: "v0.3.0-rc.2", prerelease: true, assets: [{ name: "rc.yml" }], body: "## 体验优化" },
  ]));
  const { invoke, request } = setup();
  request.mockResolvedValue(metadata("0.3.0-rc.2"));
  invoke("preferences", { channel: "prerelease" });
  expect((await invoke("check")).releaseNotes).toBe("## 体验优化");
  expect(request.mock.lastCall?.[0].path).toContain("/releases/download/v0.3.0-rc.2/rc.yml");
});

it("reports progress, requires confirmation and waits for managed shutdown before installing", async () => {
  const { invoke, send, stop, install } = setup();
  await invoke("check");
  expect((await invoke("download")).status).toBe("downloaded");
  expect(fetch).toHaveBeenCalledWith(feed + "/SHA256SUMS.txt", expect.anything());
  expect(send).toHaveBeenCalledWith("flow:updater-event", expect.objectContaining({ status: "downloading", progress: 52 }));
  mocks.confirm.mockReturnValueOnce(0);
  expect(await invoke("install", 3)).toBe(false);
  expect(mocks.confirm.mock.lastCall?.[1].detail).toContain("3 项任务");
  expect(stop).not.toHaveBeenCalled();
  let finishShutdown!: () => void;
  stop.mockReturnValueOnce(new Promise<void>(resolve => { finishShutdown = resolve; }));
  const installing = invoke("install", 3);
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  expect(install).not.toHaveBeenCalled();
  finishShutdown();
  expect(await installing).toBe(true);
  expect(install).toHaveBeenCalledExactlyOnceWith(false, true);
});

it.each(["missing", "corrupt", "changed", "shutdown"])("fails closed on %s", async failure => {
  const { invoke, file, stop, install } = setup();
  await invoke("check");
  if (failure === "missing") vi.mocked(fetch).mockResolvedValueOnce(new Response(digest + "  other.exe"));
  if (failure === "corrupt") writeFileSync(file, "broken");
  await invoke("download");
  if (failure === "changed") writeFileSync(file, "modified after download");
  if (failure === "shutdown") stop.mockRejectedValueOnce(new Error("timeout"));
  expect(await invoke("install", 0)).toBe(false);
  expect(invoke("state").status).toBe("error");
  expect(install).not.toHaveBeenCalled();
  if (failure !== "shutdown") expect(stop).not.toHaveBeenCalled();
});

it("prefers Electron net.fetch, falls back from GitHub API 403 to latest.yml, and formats speed + cause errors", async () => {
  vi.stubEnv("FLOW_UPDATE_FEED_URL", "");
  const netFetch = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("rate limit", { status: 403 }))
    .mockResolvedValueOnce(new Response(metadata("0.2.0")));
  mocks.netFetch = netFetch;
  const { invoke, updater, download } = setup();
  const checked = await invoke("check");
  expect(checked).toMatchObject({ status: "available", availableVersion: "0.2.0" });
  expect(fetch).not.toHaveBeenCalled();
  expect(netFetch).toHaveBeenNthCalledWith(
    1,
    "https://api.github.com/repos/jiangzuojiben/Flow/releases/latest",
    expect.objectContaining({ bypassCustomProtocolHandlers: true }),
  );
  expect(netFetch).toHaveBeenNthCalledWith(
    2,
    "https://github.com/jiangzuojiben/Flow/releases/latest/download/latest.yml",
    expect.objectContaining({ bypassCustomProtocolHandlers: true }),
  );

  // Surface error.cause on failure and allow direct retry without re-checking.
  const causeErr = new TypeError("fetch failed", { cause: Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }) });
  netFetch.mockRejectedValueOnce(causeErr).mockRejectedValueOnce(causeErr).mockRejectedValueOnce(causeErr);
  const failedPromise = invoke("download");
  await vi.advanceTimersByTimeAsync(5_000);
  const failed = await failedPromise;
  expect(failed.status).toBe("error");
  expect(failed.availableVersion).toBe("0.2.0");
  expect(failed.error).toContain("ETIMEDOUT");

  netFetch.mockResolvedValueOnce(new Response(`${digest}  ${filename}\r\n`));
  download.mockImplementationOnce(async () => {
    updater.emit("download-progress", {
      percent: 42, bytesPerSecond: 1.5 * 1024 * 1024, transferred: 1024 * 1024, total: 2.5 * 1024 * 1024, delta: 1024,
    });
    expect(invoke("state").detail).toContain("1.5 MB/s");
    expect(invoke("state").detail).toContain("1.0 MB / 2.5 MB");
    return [join(mocks.root, filename)];
  });
  const retried = await invoke("download");
  expect(retried.status).toBe("downloaded");
});

it("cancels an in-flight download cleanly and restores available state", async () => {
  const { invoke, download } = setup();
  await invoke("check");
  download.mockImplementationOnce((token) => new Promise<string[]>((_resolve, reject) => {
    token?.on("cancel", () => reject(Object.assign(new Error("cancelled"), { name: "CancellationError" })));
  }));
  const downloading = invoke("download");
  await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
  const cancelled = await invoke("cancel");
  expect(cancelled).toMatchObject({ status: "available", availableVersion: "0.2.0", progress: undefined });
  expect(cancelled.detail).toContain("已取消下载");
  expect((await downloading).status).toBe("available");
});
