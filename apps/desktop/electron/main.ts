import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, join } from "node:path";

let mainWindow: BrowserWindow | null = null;
let managedServerProcess: ChildProcess | null = null;
let serverUrl = process.env.FLOW_SERVER_URL || "http://127.0.0.1:4317";

const isSmokeTest =
  process.argv.includes("--smoke-test") || process.env.FLOW_SMOKE_TEST === "1";

async function waitForServerHealth(baseUrl: string, timeoutMs = 12_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return true;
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
    await waitForServerHealth(serverUrl, 10_000);
    return;
  }

  const port = "4317";
  serverUrl = `http://127.0.0.1:${port}`;
  managedServerProcess = spawn("node", [serverEntry], {
    env: {
      ...process.env,
      FLOW_SERVER_PORT: port,
    },
    stdio: "inherit",
    windowsHide: true,
  });

  const healthy = await waitForServerHealth(serverUrl, 12_000);
  if (!healthy) {
    throw new Error(`Flow backend server failed to become healthy at ${serverUrl}`);
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle("flow:get-server-url", () => serverUrl);

  ipcMain.handle("flow:pick-directory", async () => {
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, {
          title: "Select Git Repository or Workspace Folder",
          properties: ["openDirectory"],
        })
      : await dialog.showOpenDialog({
          title: "Select Git Repository or Workspace Folder",
          properties: ["openDirectory"],
        });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle("flow:open-in-explorer", async (_event, targetPath: string) => {
    if (targetPath && existsSync(targetPath)) {
      await shell.openPath(targetPath);
    }
  });
}

async function createMainWindow(): Promise<void> {
  const preloadPath = join(__dirname, "preload.cjs");

  mainWindow = new BrowserWindow({
    width: 1460,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    show: !isSmokeTest,
    title: "Flow ADE — Multi-Agent Worktree & Workflow Orchestrator",
    backgroundColor: "#090d16",
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  const rendererDevUrl = process.env.FLOW_RENDERER_URL;
  if (rendererDevUrl) {
    await mainWindow.loadURL(rendererDevUrl);
  } else {
    const indexHtml = resolve(__dirname, "../dist/index.html");
    await mainWindow.loadFile(indexHtml);
  }

  if (isSmokeTest) {
    const title = mainWindow.getTitle();
    const healthRes = await fetch(`${serverUrl}/api/health`);
    const healthJson = (await healthRes.json()) as { ok?: boolean };
    if (healthJson.ok) {
      console.log(`[flow-desktop] SMOKE_TEST_OK title="${title}" server="${serverUrl}"`);
      app.exit(0);
    } else {
      console.error("[flow-desktop] SMOKE_TEST_FAILED health check not ok");
      app.exit(1);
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
    if (isSmokeTest) {
      app.exit(1);
    }
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", () => {
  if (managedServerProcess && !managedServerProcess.killed) {
    managedServerProcess.kill();
    managedServerProcess = null;
  }
});
