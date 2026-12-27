import { app, BrowserWindow, dialog, ipcMain, Menu, powerSaveBlocker, shell } from "electron";
import { hostname } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { configureBrowserTabs } from "./browser.js";
import { listLocalOrcaProjects } from "./orca.js";
import { palettes } from "../src/workbench/appearance.js";
import { registerNotifications } from "./notifications.js";

let mainWindow: BrowserWindow | null = null;
let managedServerProcess: ChildProcess | null = null;
let stoppingServer = false;
let startupFailed = false;
let powerBlocker: number | undefined;
let keepsDisplayOn = false;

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
let serverUrl = process.env.FLOW_SERVER_URL || "http://127.0.0.1:" + (process.env.FLOW_SERVER_PORT || "4317");
app.setName("Flow");
if (process.platform === "win32") app.setAppUserModelId("dev.flow.ade");
if (!app.commandLine.hasSwitch("user-data-dir")) {
  const profile = join(app.getPath("appData"), "Flow");
  mkdirSync(profile, { recursive: true });
  app.setPath("userData", profile);
}

const isSmokeTest =
  process.argv.includes("--smoke-test") || process.env.FLOW_SMOKE_TEST === "1";

async function waitForServerHealth(baseUrl: string, timeoutMs = 12_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1400) });
      if (res.ok) {
        const health = await res.json() as { ok?: boolean; pid?: number; dataDir?: string };
        if (health.ok && health.pid && health.dataDir) return true;
      }
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function ensureBackendServer(): Promise<void> {
  if (await waitForServerHealth(serverUrl, 600)) {
    return;
  }

  // Spawn supervised Node v24 Core Runtime process (T3 Code / Orca backend-owner pattern)
  const serverEntry = resolve(__dirname, "../../server/dist/index.js");
  if (!existsSync(serverEntry)) {
    console.warn(`[flow-desktop] Built server entry not found at ${serverEntry}; expecting external dev server.`);
    if (!await waitForServerHealth(serverUrl, 10_000)) throw new Error("未能连接 Flow 服务，请先运行 npm run build。");
    return;
  }

  const port = new URL(serverUrl).port || "4317";
  serverUrl = `http://127.0.0.1:${port}`;
  managedServerProcess = spawn(process.env.FLOW_NODE_BINARY || "node", [serverEntry], {
    env: {
      ...process.env,
      FLOW_SERVER_PORT: port,
      FLOW_MANAGED_SERVER: "1",
    },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    windowsHide: true,
  });
  managedServerProcess.on("error", error => console.error("[flow-desktop] backend process failed:", error));

  const healthy = await waitForServerHealth(serverUrl, 12_000);
  if (!healthy) {
    throw new Error(`Flow backend server failed to become healthy at ${serverUrl}`);
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle("flow:get-server-url", () => serverUrl);
  ipcMain.handle("flow:hostname", () => hostname());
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
  const preloadPath = join(__dirname, "preload.cjs");
  const icon = join(__dirname, process.env.FLOW_RENDERER_URL ? "../public" : "../dist", "flow.png");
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
  win.webContents.on("render-process-gone", () => keepAwake(false));
  win.once("closed", () => { keepAwake(false); mainWindow = null; });
  configureBrowserTabs(win.webContents, serverUrl, process.env.FLOW_RENDERER_URL);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.on("will-prevent-unload", (event) => {
    // Electron proceeds with the close when the veto is cancelled.
    if (isWindowTest || isSmokeTest || dialog.showMessageBoxSync(win, {
      type: "warning", title: "Flow", message: "有更改尚未保存",
      detail: "继续操作可能丢失未保存的草稿、附件、文件或工作流修改，或中断草稿清理。",
      buttons: ["取消", "放弃更改"], defaultId: 0, cancelId: 0, noLink: true,
    }) === 1) event.preventDefault();
  });
  if (!isSmokeTest && !isWindowTest) {
    win.once("ready-to-show", () => {
      if (state.maximized) win.maximize();
      win.show();
    });
    win.on("close", () => {
      try {
        const { width, height } = win.getNormalBounds();
        writeFileSync(boundsFile, JSON.stringify({ width, height, maximized: win.isMaximized() }));
      } catch {
        // A read-only profile must not prevent quitting.
      }
    });
  }

  const rendererDevUrl = process.env.FLOW_RENDERER_URL;
  if (rendererDevUrl) {
    await mainWindow.loadURL(rendererDevUrl);
  } else {
    const indexHtml = resolve(__dirname, "../dist/index.html");
    await mainWindow.loadFile(indexHtml);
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

app.whenReady().then(async () => {
  try {
    registerIpcHandlers();
    await ensureBackendServer();
    await createMainWindow();
  } catch (err) {
    console.error("[flow-desktop] startup failed:", err);
    if (!isSmokeTest && !isWindowTest) dialog.showErrorBox("无法启动 Flow", String(err));
    startupFailed = true;
    if (managedServerProcess?.pid && managedServerProcess.exitCode === null) app.quit();
    else app.exit(1);
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (!mainWindow && !stoppingServer && app.isReady()) void createMainWindow();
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
