import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, powerSaveBlocker, shell } from "electron";
import { registerProjectTools } from "./projectTools.js";
import { registerReviewWindow } from "./reviewWindow.js";
import { hostname } from "node:os";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { configureBrowserTabs } from "./browser.js";
import { registerCloseGuard, type CloseGuardController } from "./closeGuard.js";
import { applyElectronProxy, registerProxyIpc, sanitizeProxySettingsInput } from "./proxy.js";
import { listLocalOrcaProjects } from "./orca.js";
import { palettes } from "../src/workbench/appearance.js";
import { registerNotifications } from "./notifications.js";
import {
  checkNodeRuntime,
  classifyStartupFailure,
  extractLaunchDirectory,
  formatDiagnosticsReport,
  isAllowedStartupUrl,
  MIN_REQUIRED_NODE_MAJOR,
  probeServerEndpoint,
  StartupLogBuffer,
  type StartupErrorCode,
  type StartupState,
} from "./startup.js";
import { registerAppUpdater } from "./updater.js";

let mainWindow: BrowserWindow | null = null;
let closeGuard: CloseGuardController | null = null;
let splashWindow: BrowserWindow | null = null;
let mainWindowLoaded = false;
let managedServerProcess: ChildProcess | null = null;
let stoppingServer = false;
let startupFailed = false;
let booting = false;
let powerBlocker: number | undefined;
let keepsDisplayOn = false;
let ipcRegistered = false;
let pendingOpenProjectPath: string | null = null;

function keepAwake(enabled: boolean, display = false) {
  if (powerBlocker !== undefined && (!enabled || keepsDisplayOn !== display)) {
    powerSaveBlocker.stop(powerBlocker);
    powerBlocker = undefined;
  }
  if (enabled && powerBlocker === undefined) {
    keepsDisplayOn = display;
    powerBlocker = powerSaveBlocker.start(display ? "prevent-display-sleep" : "prevent-app-suspension");
  }
  return powerBlocker !== undefined;
}

const isWindowTest = process.env.FLOW_E2E === "1";
const isSmokeTest =
  process.argv.includes("--smoke-test") || process.env.FLOW_SMOKE_TEST === "1";
const shouldShowSplash =
  (!isSmokeTest && !isWindowTest) || process.env.FLOW_TEST_SPLASH === "1";

let serverUrl = process.env.FLOW_SERVER_URL || "http://127.0.0.1:" + (process.env.FLOW_SERVER_PORT || "4317");

app.setName("Flow");
if (process.platform === "win32") app.setAppUserModelId("dev.flow.ade");
if (!app.commandLine.hasSwitch("user-data-dir")) {
  const profile = join(app.getPath("appData"), "Flow");
  mkdirSync(profile, { recursive: true });
  app.setPath("userData", profile);
}

const allowMultiInstance = process.env.FLOW_ALLOW_MULTI_INSTANCE === "1";
const hasSingleInstanceLock = allowMultiInstance ? true : app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else if (!isSmokeTest && !isWindowTest) {
  pendingOpenProjectPath = extractLaunchDirectory(process.argv, process.cwd());
}

const startupLogs = new StartupLogBuffer();
let startupState: StartupState = {
  phase: "initializing",
  progress: 10,
  stepLabel: "正在初始化 Flow…",
  serverUrl,
  logs: [],
  attempt: 1,
};

class StartupFailureError extends Error {
  constructor(
    readonly code: StartupErrorCode,
    message: string,
    readonly exitCode?: number | null
  ) {
    super(message);
  }
}

function pushSplashState(): void {
  if (!splashWindow || splashWindow.isDestroyed()) return;
  if (!splashWindow.webContents.isLoading()) {
    splashWindow.webContents.send("flow:splash-state", startupState);
  }
}

function updateStartupState(patch: Partial<StartupState>): void {
  const prevError = startupState.phase === "error";
  startupState = {
    ...startupState,
    ...patch,
    serverUrl,
    logs: startupLogs.snapshot(),
  };
  if (splashWindow && !splashWindow.isDestroyed()) {
    if (startupState.phase === "error" && !prevError) {
      splashWindow.setSize(580, 460);
      splashWindow.center();
    } else if (startupState.phase !== "error" && prevError) {
      splashWindow.setSize(460, 300);
      splashWindow.center();
    }
  }
  pushSplashState();
}

function closeSplashWindow(): void {
  if (!splashWindow || splashWindow.isDestroyed()) {
    splashWindow = null;
    return;
  }
  const win = splashWindow;
  splashWindow = null;
  win.close();
}

function stopManagedServerNow(forUpdate = false): Promise<void> {
  const child = managedServerProcess;
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) {
    managedServerProcess = null;
    return Promise.resolve();
  }
  return new Promise((done, reject) => {
    const onExit = () => {
      clearTimeout(timeout);
      if (managedServerProcess === child) managedServerProcess = null;
      done();
    };
    const fallback = () => {
      if (forUpdate) {
        clearTimeout(timeout);
        child.off("exit", onExit);
        reject(new Error("本地运行时未正常停止，已取消安装。请稍后重试。"));
        return;
      }
      try { child.kill(); } catch { /* ignore */ }
    };
    const timeout = setTimeout(fallback, forUpdate ? 10_000 : 3000);
    child.once("exit", onExit);
    if (child.connected) {
      child.send("flow:shutdown", err => { if (err) fallback(); });
    } else fallback();
  });
}

function resolveRuntimePaths() {
  if (app.isPackaged) {
    return {
      serverEntry: join(process.resourcesPath, "server", "dist", "index.js"),
      flowCli: join(process.resourcesPath, "bin", "flow.exe"),
      icon: join(app.getAppPath(), "dist", "flow.png"),
      indexHtml: join(app.getAppPath(), "dist", "index.html"),
    };
  }
  return {
    serverEntry: resolve(__dirname, "../../server/dist/index.js"),
    flowCli: resolve(__dirname, "../../cli/dist/flow.exe"),
    icon: join(__dirname, process.env.FLOW_RENDERER_URL ? "../public" : "../dist", "flow.png"),
    indexHtml: resolve(__dirname, "../dist/index.html"),
  };
}

async function createSplashWindow(): Promise<void> {
  if (!shouldShowSplash || (splashWindow && !splashWindow.isDestroyed())) return;
  const preloadPath = join(__dirname, "splash-preload.cjs");
  const splashFile = join(__dirname, "splash.html");
  const { icon } = resolveRuntimePaths();
  const scheme = nativeTheme.shouldUseDarkColors ? "dark" : "light";

  splashWindow = new BrowserWindow({
    width: 460,
    height: 300,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: true,
    show: false,
    center: true,
    title: "Flow · 启动中",
    icon,
    backgroundColor: palettes[scheme].canvas,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const win = splashWindow;
  win.once("closed", () => {
    if (splashWindow === win) splashWindow = null;
  });
  win.webContents.on("did-finish-load", () => {
    pushSplashState();
  });
  if (!isWindowTest && !isSmokeTest) {
    win.once("ready-to-show", () => {
      if (!win.isDestroyed()) win.show();
    });
  }
  await win.loadFile(splashFile, { query: { theme: scheme } });
}

async function ensureBackendServer(): Promise<void> {
  updateStartupState({ phase: "checking_env", progress: 22, stepLabel: "正在检查本地运行时状态…", error: undefined });
  startupLogs.push("startup", `Probing ${serverUrl}/api/health`);

  const initialProbe = await probeServerEndpoint(serverUrl, 700);
  if (initialProbe.status === "flow") {
    startupLogs.push("startup", `Connected to existing Flow server (pid=${initialProbe.health?.pid ?? "unknown"})`);
    return;
  }
  if (initialProbe.status === "occupied") {
    startupLogs.push("startup", initialProbe.detail || "Target port is occupied by another service");
    throw new StartupFailureError("PORT_IN_USE", initialProbe.detail || `端口被其他本地程序占用 (${serverUrl})`);
  }

  // Spawn supervised Node v24 Core Runtime process (T3 Code / Orca backend-owner pattern)
  const { serverEntry } = resolveRuntimePaths();
  if (!existsSync(serverEntry)) {
    startupLogs.push("startup", `Built server entry not found at ${serverEntry}`);
    if (process.env.FLOW_RENDERER_URL) {
      updateStartupState({ phase: "waiting_health", progress: 55, stepLabel: "正在等待开发服务器就绪…" });
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const probe = await probeServerEndpoint(serverUrl, 1000);
        if (probe.status === "flow") return;
        if (probe.status === "occupied") {
          throw new StartupFailureError("PORT_IN_USE", probe.detail || "端口被其他程序占用");
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    throw new StartupFailureError("MISSING_BUILD", "未能连接 Flow 服务，且未找到构建产物，请先运行 npm run build。");
  }

  updateStartupState({ phase: "checking_env", progress: 34, stepLabel: `正在检查 Node.js ${MIN_REQUIRED_NODE_MAJOR}+ 运行环境…` });
  const nodeCheck = await checkNodeRuntime({ minMajor: MIN_REQUIRED_NODE_MAJOR });
  if (!nodeCheck.ok) {
    startupLogs.push("startup:err", nodeCheck.detail);
    throw new StartupFailureError(nodeCheck.code, nodeCheck.detail);
  }
  startupLogs.push("startup", `Using Node runtime ${nodeCheck.version} (${nodeCheck.binary})`);

  const port = new URL(serverUrl).port || "4317";
  serverUrl = `http://127.0.0.1:${port}`;
  updateStartupState({ phase: "starting_server", progress: 48, stepLabel: "正在启动本地运行时…" });
  startupLogs.push("startup", `Spawning ${nodeCheck.binary} ${serverEntry} on port ${port}`);

  const child = spawn(nodeCheck.binary, [serverEntry], {
    env: {
      ...process.env,
      FLOW_NODE_BINARY: nodeCheck.binary,
      FLOW_SERVER_PORT: port,
      FLOW_MANAGED_SERVER: "1",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  managedServerProcess = child;

  const childState: {
    spawnError: Error | null;
    earlyExit: { code: number | null; signal: NodeJS.Signals | null } | null;
  } = { spawnError: null, earlyExit: null };

  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    process.stdout.write(chunk);
    startupLogs.push("server", chunk);
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    process.stderr.write(chunk);
    startupLogs.push("server:err", chunk);
  });
  child.once("error", (error) => {
    childState.spawnError = error;
    console.error("[flow-desktop] backend process failed:", error);
    startupLogs.push("startup:err", String(error));
  });
  child.once("exit", (code, signal) => {
    childState.earlyExit = { code, signal };
    startupLogs.push("server", `Exited (code=${code ?? "null"}, signal=${signal ?? "none"})`);
  });

  updateStartupState({ phase: "waiting_health", progress: 68, stepLabel: "正在等待本地运行时通过健康检查…" });
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (childState.spawnError) {
      managedServerProcess = null;
      throw new StartupFailureError("SPAWN_FAILED", childState.spawnError.message);
    }
    if (childState.earlyExit) {
      managedServerProcess = null;
      throw new StartupFailureError(
        "SERVER_EXITED",
        `本地运行时在就绪前已退出（退出码 ${childState.earlyExit.code ?? "未知"}）。`,
        childState.earlyExit.code
      );
    }
    const probe = await probeServerEndpoint(serverUrl, 1200);
    if (probe.status === "flow") {
      startupLogs.push("startup", `Flow server healthy at ${serverUrl}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  await stopManagedServerNow();
  throw new StartupFailureError("HEALTH_TIMEOUT", `Flow 本地服务启动超时 (${serverUrl})`);
}

function deliverOpenProjectPath(dirPath: string): void {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindowLoaded) {
    mainWindow.webContents.send("flow:open-project-path", dirPath);
  } else {
    pendingOpenProjectPath = dirPath;
  }
}

function registerIpcHandlers(): void {
  if (ipcRegistered) return;
  registerReviewWindow(() => mainWindow);
  registerProjectTools(() => mainWindow, () => serverUrl);
  ipcRegistered = true;

  ipcMain.handle("flow:get-server-url", () => serverUrl);
  ipcMain.handle("flow:hostname", () => hostname());
  ipcMain.handle("flow:cli-path", async (event, action: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame ||
        process.platform !== "win32" || !(action === "status" || action === "install" || action === "uninstall"))
      throw new Error("请从 Flow 的终端设置管理命令行。");
    const { flowCli } = resolveRuntimePaths();
    const args = ["cli", action, "--json"];
    if (action !== "status") args.push("--yes");
    const { stdout } = await promisify(execFile)(flowCli, args, { windowsHide: true, timeout: 20000 });
    const response = JSON.parse(stdout);
    if (response.ok !== true || typeof response.result?.installed !== "boolean") throw new Error("命令行状态读取失败。");
    return response.result;
  });
  ipcMain.handle("flow:get-startup-context", (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
      return { skipAutoOnboarding: true, forceOnboarding: false };
    }
    const pending = pendingOpenProjectPath ?? undefined;
    pendingOpenProjectPath = null;
    return {
      skipAutoOnboarding: (isWindowTest || isSmokeTest) && process.env.FLOW_TEST_ONBOARDING !== "1",
      forceOnboarding: process.env.FLOW_TEST_ONBOARDING === "1",
      ...(pending ? { pendingProjectPath: pending } : {}),
    };
  });

  ipcMain.handle("flow:splash-state", (event) => {
    if (splashWindow && event.sender !== splashWindow.webContents) return startupState;
    return startupState;
  });
  ipcMain.handle("flow:splash-retry", async (event) => {
    if (!splashWindow || event.sender !== splashWindow.webContents || booting) return;
    startupState.attempt += 1;
    startupLogs.push("startup", `Retrying startup (attempt #${startupState.attempt})`);
    await stopManagedServerNow();
    void bootApplication();
  });
  ipcMain.handle("flow:splash-copy-diagnostics", (event) => {
    if (!splashWindow || event.sender !== splashWindow.webContents) return false;
    const report = formatDiagnosticsReport(startupState, {
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron,
      platform: process.platform,
      nodeVersion: process.version,
    });
    clipboard.writeText(report);
    return true;
  });
  ipcMain.handle("flow:splash-open-url", async (event, targetUrl: string) => {
    if (!splashWindow || event.sender !== splashWindow.webContents) return false;
    if (typeof targetUrl !== "string" || !isAllowedStartupUrl(targetUrl)) return false;
    await shell.openExternal(targetUrl);
    return true;
  });
  ipcMain.on("flow:splash-quit", (event) => {
    if (!splashWindow || event.sender !== splashWindow.webContents) return;
    startupFailed = true;
    app.quit();
  });

  registerAppUpdater(() => mainWindow, async () => {
    await stopManagedServerNow(true);
    closeGuard?.allowClose();
  });
  registerProxyIpc(() => mainWindow);

  ipcMain.handle("flow:list-orca-projects", event => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error("请从 Flow 主窗口打开项目列表。");
    }
    return listLocalOrcaProjects();
  });
  ipcMain.handle("flow:keep-awake", (event, enabled: boolean, display?: boolean) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) return false;
    return keepAwake(enabled === true, display === true);
  });
  ipcMain.handle("flow:zoom", (event, zoom: number) => {
    if (!Number.isFinite(zoom)) return;
    const factor = Math.min(1.6, Math.max(0.75, zoom));
    event.sender.setZoomFactor(factor);
    if (process.platform !== "darwin") {
      mainWindow?.setTitleBarOverlay({ height: Math.floor(35 * factor) });
    }
  });

  ipcMain.handle("flow:pick-directory", async () => {
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, {
          title: "选择 Git 仓库或项目文件夹",
          properties: ["openDirectory"],
        })
      : await dialog.showOpenDialog({
          title: "选择 Git 仓库或项目文件夹",
          properties: ["openDirectory"],
        });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle("flow:pick-agent-executable", async () => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "选择智能体可执行文件",
      properties: ["openFile"],
      filters: process.platform === "win32" ? [{ name: "可执行文件", extensions: ["exe", "cmd", "bat", "com"] }] : [],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });

  ipcMain.handle("flow:settings-chrome", (event, frame: boolean, scheme: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) return;
    const colors = scheme === "light" ? palettes.light : palettes.dark;
    mainWindow.setBackgroundColor(colors.frame);
    if (process.platform !== "darwin") mainWindow.setTitleBarOverlay({
      color: frame === true ? colors.frame : colors.canvas, symbolColor: colors.text,
    });
  });

  ipcMain.handle("flow:open-in-explorer", async (_event, targetPath: string) => {
    if (targetPath && existsSync(targetPath) && statSync(targetPath).isDirectory()) {
      await shell.openPath(targetPath);
    }
  });
}

async function createMainWindow(): Promise<void> {
  updateStartupState({ phase: "loading_window", progress: 88, stepLabel: "正在加载工作台界面…" });
  const preloadPath = join(__dirname, "preload.cjs");
  const { icon, indexHtml } = resolveRuntimePaths();
  const boundsFile = join(app.getPath("userData"), "flow-window.json");
  const state = { width: 1460, height: 920, maximized: false };
  if (!isSmokeTest && !isWindowTest) {
    try {
      const last = JSON.parse(readFileSync(boundsFile, "utf8"));
      if (Number.isInteger(last.width) && Number.isInteger(last.height)) {
        state.width = last.width;
        state.height = last.height;
        state.maximized = Boolean(last.maximized);
      }
    } catch {
      // First launch or an unreadable window state.
    }
  }
  if (process.platform !== "darwin") Menu.setApplicationMenu(null);

  mainWindowLoaded = false;
  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    minWidth: 760,
    minHeight: 480,
    show: false,
    title: "Flow",
    icon,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    titleBarOverlay: process.platform === "darwin" ? false :
      { color: palettes.dark.canvas, symbolColor: palettes.dark.text, height: 35 },
    backgroundColor: palettes.dark.frame,
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      sandbox: true,
      backgroundThrottling: !isWindowTest,
    },
  });

  const win = mainWindow;
  registerNotifications(win);
  closeGuard = registerCloseGuard(win, { skipConfirm: isWindowTest || isSmokeTest });
  win.webContents.on("render-process-gone", () => keepAwake(false));
  win.once("closed", () => { keepAwake(false); closeGuard = null; mainWindowLoaded = false; mainWindow = null; });
  configureBrowserTabs(win.webContents, serverUrl, process.env.FLOW_RENDERER_URL);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  if (!isSmokeTest && !isWindowTest) {
    win.once("ready-to-show", () => {
      if (state.maximized) win.maximize();
      win.show();
      updateStartupState({ phase: "ready", progress: 100, stepLabel: "准备就绪" });
      closeSplashWindow();
    });
    win.on("close", (event) => {
      if (event.defaultPrevented) return;
      try {
        const { width, height } = win.getNormalBounds();
        writeFileSync(boundsFile, JSON.stringify({ width, height, maximized: win.isMaximized() }));
      } catch {
        // A read-only profile must not prevent quitting.
      }
    });
  }

  try {
    const rendererDevUrl = process.env.FLOW_RENDERER_URL;
    if (rendererDevUrl) {
      await mainWindow.loadURL(rendererDevUrl);
    } else {
      await mainWindow.loadFile(indexHtml);
    }
    mainWindowLoaded = true;
    if (isWindowTest) {
      void win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true }).catch(() => {});
    }
    if (isWindowTest && process.env.FLOW_TEST_SPLASH === "1") {
      updateStartupState({ phase: "ready", progress: 100, stepLabel: "准备就绪" });
      closeSplashWindow();
    }
  } catch (err) {
    if (!win.isDestroyed()) win.destroy();
    mainWindow = null;
    mainWindowLoaded = false;
    throw new StartupFailureError("WINDOW_FAILED", err instanceof Error ? err.message : String(err));
  }

  if (isSmokeTest) {
    const ready = await win.webContents.executeJavaScript(`
      new Promise(resolve => {
        const start = Date.now();
        const check = () => {
          if (window.flowDesktop?.isElectron && document.querySelector(".workspace .status-bar[data-connected=true]")) resolve(true);
          else if (Date.now() - start > 8000) resolve(false);
          else setTimeout(check, 80);
        };
        check();
      })
    `);
    if (!ready) throw new Error("工作区未能连接本地服务");
    const title = mainWindow.getTitle();
    const healthRes = await fetch(`${serverUrl}/api/health`);
    const healthJson = (await healthRes.json()) as { ok?: boolean };
    if (healthJson.ok) {
      console.log(`[flow-desktop] SMOKE_TEST_OK title="${title}" server="${serverUrl}"`);
      app.quit();
    } else {
      console.error("[flow-desktop] SMOKE_TEST_FAILED health check not ok");
      throw new Error("运行时未能通过健康检查");
    }
  }
}

async function bootApplication(): Promise<void> {
  if (booting) return;
  booting = true;
  startupFailed = false;
  try {
    registerIpcHandlers();
    if (shouldShowSplash) await createSplashWindow();
    await ensureBackendServer();
    try {
      const response = await fetch(`${serverUrl}/api/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "network.proxy.get" }),
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) {
        const payload = (await response.json()) as { ok?: boolean; result?: { proxy?: unknown } };
        const initialProxy = sanitizeProxySettingsInput(payload?.result?.proxy);
        if (payload?.ok && initialProxy) {
          await applyElectronProxy(initialProxy);
        }
      }
    } catch {
      // Best-effort initial proxy sync; renderer also syncs on update.
    }
    await createMainWindow();
  } catch (err) {
    console.error("[flow-desktop] startup failed:", err);
    const failure = err instanceof StartupFailureError ? err : undefined;
    const diagnostic = classifyStartupFailure({
      code: failure?.code,
      serverUrl,
      message: err instanceof Error ? err.message : String(err),
      exitCode: failure?.exitCode,
      logs: startupLogs.snapshot(),
    });
    if (shouldShowSplash && splashWindow && !splashWindow.isDestroyed()) {
      updateStartupState({
        phase: "error",
        progress: 100,
        stepLabel: diagnostic.title,
        error: diagnostic,
      });
      return;
    }
    if (!isSmokeTest && !isWindowTest) dialog.showErrorBox(diagnostic.title, diagnostic.detail);
    startupFailed = true;
    if (managedServerProcess?.pid && managedServerProcess.exitCode === null) app.quit();
    else app.exit(1);
  } finally {
    booting = false;
  }
}

if (hasSingleInstanceLock) {
  app.on("second-instance", (_event, argv, workingDirectory) => {
    const dir = extractLaunchDirectory(argv, workingDirectory);
    const target = mainWindow && !mainWindow.isDestroyed()
      ? mainWindow
      : splashWindow && !splashWindow.isDestroyed()
        ? splashWindow
        : null;
    if (target) {
      if (target.isMinimized()) target.restore();
      if (!target.isVisible() && !isWindowTest && !isSmokeTest) target.show();
      target.focus();
    }
    if (dir) deliverOpenProjectPath(dir);
  });

  app.whenReady().then(() => {
    void bootApplication();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  app.on("activate", () => {
    if (!mainWindow && !splashWindow && !stoppingServer && app.isReady()) {
      void bootApplication();
    }
  });

  app.on("will-quit", event => {
    const child = managedServerProcess;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    event.preventDefault();
    if (stoppingServer) return;
    stoppingServer = true;
    // Allow the runtime to finish aborting turns and close ConPTY and SQLite.
    // Only the backend owned by this instance receives the shutdown message.
    const force = setTimeout(() => child.kill(), 5000);
    child.once("exit", () => {
      clearTimeout(force);
      managedServerProcess = null;
      if (isSmokeTest) console.log("[flow-desktop] SERVER_CLOSED code=" + child.exitCode);
      if (startupFailed) app.exit(1);
      else app.quit();
    });
    if (child.connected) child.send("flow:shutdown", err => { if (err) child.kill(); });
    else child.kill();
  });
}
