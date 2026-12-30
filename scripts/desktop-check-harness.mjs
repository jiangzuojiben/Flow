import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

// Shared isolated harness for desktop E2E suites: real Electron renderer,
// private user profile, temporary Git repository, offline-only provider guard,
// and isolated local preview HTTP server.
export async function withDesktopHarness({ failureName = "failure", githubApi, pluginFetch, offlineAgents = false, cliProfile = false } = {}, run) {
  const output = resolve("output/playwright");
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), "flow-window-check-"));
  const project = join(dir, "Flow");
  const notes = join(dir, "Local Notes");
  const git = (...args) => execFileSync("git", args, { cwd: project, windowsHide: true, stdio: "pipe" });
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(notes, { recursive: true });
  git("init", "-b", "main");
  git("config", "user.email", "test@flow.local");
  git("config", "user.name", "Flow UI");
  git("config", "commit.gpgSign", "false");
  writeFileSync(join(project, "src", "index.ts"), "export const greeting = 'Welcome to Flow';\n");
  writeFileSync(join(project, "README.md"), "# Flow\n");
  const reviewPath = join(project, "src", "queue.ts");
  writeFileSync(reviewPath, [
    "type Job = { id: string; title: string };", "",
    "export function nextJob(jobs: Job[]) {",
    "  const index = jobs.length - 1;", "  return jobs[index];", "}", "",
    "export function canRun(working: boolean) {", "  return !working;", "}", "",
  ].join("\n"));
  git("add", ".");
  git("commit", "-m", "Initialize");
  git("branch", "feature/navigation");

  const reservation = createServer();
  const port = await bindTestPort(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const server = await createFlowServer({ port, dataDir: join(dir, "runtime"), githubApi, pluginFetch });
  // The isolated Mock profile must not start quota polling for installed
  // providers on the host. Keep the live approval stream and agent picker.
  const { settings, approvals } = server.sessions.adapters;
  server.store.setAgentStateProvider(() => ({
    installedAgents: settings.agents, agentSettings: settings.settings, agentApprovals: approvals.list(),
  }));
  // Fail a settings or tab-selection regression before any installed CLI
  // can be started by the desktop test.
  const createAgentSession = server.sessions.createSession.bind(server.sessions);
  const win = process.platform === "win32";
  const offlineAgent = join(dir, win ? "Offline Agent.cmd" : "Offline Agent");
  if (offlineAgents) {
    const script = resolve(offlineAgents === "plugins" ? "scripts/fixtures/plugin-agent.mjs" : "scripts/fixtures/agent.mjs");
    writeFileSync(offlineAgent, win
      ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  }
  server.sessions.createSession = request => {
    const fixtures = offlineAgents === "plugins" ? ["antigravity", "claude"] : ["codex", "antigravity"];
    if (offlineAgents && request.surface === "chat" && fixtures.includes(request.providerId)) {
      const agent = server.store.getSnapshot().installedAgents.find(a => a.providerId === request.providerId);
      assert.equal(agent.chatBinaryPath || agent.binaryPath, offlineAgent, "Only use the offline RPC fixtures");
    } else assert.equal(request.providerId, "mock", "Desktop checks must use Flow Mock");
    return createAgentSession(request);
  };

  const fixture = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const title = req.url === "/two" ? "页面二" : "页面一";
    res.end(`<!doctype html><html lang="zh-CN"><head><title>${title}</title>
      <style>body{font:16px system-ui;background:#1e1f23;color:#f5f5f6;padding:6vw}a{color:#8cb9fa}</style></head>
      <body><h1 id="heading" data-local-id="not-for-chat" onclick="document.title = 'Unexpected click'">Flow 本地预览</h1>
      <p>${title} · 工作区预览</p><a href="/two">下一页</a>
      <div style="margin-top:32px"><input type="password" value="never-include-this" aria-label="测试输入框"></div>
      <script>
        if (window.flowDesktop || window.require || window.process) document.title = "Unexpected host APIs";
        else fetch("http://127.0.0.1:${server.port}/api/health")
          .then(() => document.title = "Unexpected runtime access")
          .catch(() => document.title = "${title} · 隔离预览");
      </script></body></html>`);
  });
  await bindTestPort(fixture);
  const previewUrl = "http://127.0.0.1:" + fixture.address().port;

  let app, page;
  const errors = [];
  let expectedConflict = false;
  const until = async (test, message, timeout = 8500) => {
    const deadline = Date.now() + timeout;
    while (!await test()) {
      if (Date.now() > deadline) throw new Error(message);
      await pause(50);
    }
  };
  const shot = async name => {
    // A hidden Electron window may not paint a frame after a reload. Let the
    // native capture wake it rather than hanging the whole check on a failure.
    await Promise.race([page.evaluate(() => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())))), pause(700)]);
    const png = await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const capture = await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
      return capture.toPNG().toString("base64");
    });
    writeFileSync(join(output, name + ".png"), Buffer.from(png, "base64"));
  };
  const resize = async (width, height) => {
    await app.evaluate(({ BrowserWindow }, size) => {
      BrowserWindow.getAllWindows()[0].setContentSize(...size);
    }, [width, height]);
    await page.waitForFunction(w => Math.abs(window.innerWidth - w) < 2, width);
  };

  try {
    const env = { ...process.env, FLOW_SERVER_URL: "http://127.0.0.1:" + server.port, FLOW_E2E: "1" };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.FLOW_RENDERER_URL;
    delete env.FLOW_SMOKE_TEST;
    if (cliProfile) env.FLOW_ALLOW_MULTI_INSTANCE = "0";
    const profile = cliProfile ? join(dir, "runtime", "desktop-profile") : join(dir, "profile");
    app = await electron.launch({
      executablePath: electronPath,
      args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + profile,
        "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
      env, timeout: 20000,
    });
    page = await app.firstWindow();
    // Hidden Windows surfaces may return a stale compositor frame even after
    // the DOM has updated. Keep painting in this isolated test window only.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setBackgroundThrottling(false));
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    page.on("console", msg => {
      if (msg.type() !== "error") return;
      if (expectedConflict && msg.text().includes("400 (Bad Request)")) return;
      console.error(msg.text().slice(0, 250));
    });
    page.setDefaultTimeout(6500);

    const button = (name, parent = page) => parent.getByRole("button", { name, exact: true });
    const item = name => page.getByRole("menuitem", { name, exact: false });
    const press = key => page.keyboard.press(key);
    const composer = page.getByRole("textbox", { name: "聊天输入框" });
    const dialog = page.getByRole("dialog");
    const tabs = page.getByRole("tab");
    const search = page.getByLabel("搜索内容", { exact: true });
    const snapshot = () => server.store.getSnapshot();
    const count = (locator, expected) => until(async () => await locator.count() === expected,
      "Expected " + expected + " element(s) for " + locator);

    await page.getByText("打开项目，开始聊天").waitFor();
    // A small Windows virtual desktop can clamp the initial BrowserWindow bounds.
    // Use the same reference size as the later restore before measuring the UI.
    await resize(1460, 920);

    const mockOrcaProjects = async () => {
      await app.evaluate(({ ipcMain }, rows) => {
        ipcMain.removeHandler("flow:list-orca-projects");
        ipcMain.handle("flow:list-orca-projects", () => rows);
      }, [
        { name: "Flow", path: project, available: true },
        { name: "项目笔记", path: notes, available: true },
        { name: "离线目录", path: join(dir, "Offline"), available: false },
      ]);
    };
    const importProjectViaPath = async () => {
      await button("输入路径").click();
      await page.getByPlaceholder("输入绝对路径").fill(project);
      await button("添加项目", page.getByRole("dialog")).click();
      await dialog.waitFor({ state: "hidden" });
      await composer.waitFor();
    };

    await run({
      app, page, server, dir, project, notes, reviewPath, previewUrl, output, errors,
      git, until, shot, resize, button, item, press, composer, dialog, tabs, search,
      snapshot, count, mockOrcaProjects, importProjectViaPath, offlineAgent,
      setExpectedConflict: value => { expectedConflict = value; },
    });
    await count(page.getByRole("alert"), 0);
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error(error);
    if (page) {
      console.error((await page.locator("body").innerText({ timeout: 1000 }).catch(() => "")).slice(0, 900));
      await shot(failureName).catch(() => {});
    }
    throw error;
  } finally {
    await app?.close().catch(() => {});
    fixture.closeAllConnections();
    await new Promise(resolve => fixture.close(resolve));
    await server.close();
    // Yield to the PTY and Electron shutdown callbacks between retries.
    // On Windows the last terminal can briefly retain its working directory.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}
