import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

async function cleanupTempDir(dir) {
  await pause(250);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  } catch {
    // Windows Electron helper processes can briefly hold temp profile handles.
  }
}

async function freePort(except) {
  const srv = createServer();
  const port = await bindTestPort(srv, except);
  await new Promise(resolve => srv.close(resolve));
  return port;
}

function makeTempRepo(root, name = "SampleRepo") {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: repo, windowsHide: true, stdio: "pipe" });
  git("init", "-b", "main");
  git("config", "user.email", "test@flow.local");
  git("config", "user.name", "Flow Test");
  git("config", "commit.gpgSign", "false");
  writeFileSync(join(repo, "README.md"), "# SampleRepo\n");
  git("add", ".");
  git("commit", "-m", "Initial commit");
  return repo;
}

async function testOnboardingWizardFlow(quick = false) {
  const dir = mkdtempSync(join(tmpdir(), "flow-onboarding-check-"));
  const repo = makeTempRepo(dir, "DemoApp");
  const profileDir = join(dir, "profile");
  const port = await freePort();
  const server = await createFlowServer({ port, dataDir: join(dir, "runtime") });
  let app;

  try {
    const env = {
      ...process.env,
      FLOW_SERVER_URL: `http://127.0.0.1:${server.port}`,
      FLOW_E2E: "1",
      FLOW_TEST_ONBOARDING: "1",
    };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.FLOW_RENDERER_URL;
    delete env.FLOW_SMOKE_TEST;
    delete env.FLOW_TEST_SPLASH;

    console.log("[onboarding-check] Launching fresh profile with auto onboarding enabled...");
    app = await electron.launch({
      executablePath: electronPath,
      args: [resolve("apps/desktop/dist-electron/main.cjs"), `--user-data-dir=${profileDir}`],
      env,
      timeout: 20000,
    });
    const page = await app.firstWindow();
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    page.setDefaultTimeout(8000);

    const wizard = page.getByRole("dialog", { name: "Flow 首次引导" });
    await wizard.waitFor();

    // Step 1: Welcome & Preflight
    await wizard.getByText("欢迎使用 Flow").waitFor();
    await wizard.getByRole("button", { name: "试用 Flow Mock" }).waitFor();
    if (quick) {
      const create = server.sessions.createSession.bind(server.sessions);
      server.sessions.createSession = request => {
        assert.equal(request.providerId, "mock", "Only the offline example may start in this profile");
        return create(request);
      };
      const example = await wizard.getByLabel("离线示例任务").inputValue();
      assert.ok(example.trim().length > 0);
      await wizard.getByRole("button", { name: "试用 Flow Mock" }).click();
      await wizard.getByPlaceholder("输入 Git 仓库或文件夹的绝对路径").fill(repo);
      await wizard.getByRole("button", { name: "添加路径" }).click();
      await wizard.waitFor({ state: "hidden" });
      const composer = page.getByRole("textbox", { name: "聊天输入框" });
      await composer.waitFor();
      assert.equal(await composer.evaluate(el => (el.value ?? el.innerText).trim()), example);
      assert.equal(server.store.getSnapshot().agentSessions.length, 0);
      await page.getByRole("button", { name: "权限 · 只读规划" }).waitFor();
      await composer.press("Enter");
      await page.locator(".message.from-agent").filter({ hasText: "本轮使用只读规划模式" })
        .filter({ hasText: "README.md" }).waitFor({ timeout: 15000 });
      const [session] = server.store.getSnapshot().agentSessions;
      assert.equal(session.policy, "plan_readonly");
      assert.deepEqual(errors, []);
      console.log("[onboarding-check] Quick start opened an unsent draft in two clicks and the local read-only reply listed the fixture.");
      return;
    }
    await wizard.getByRole("button", { name: "完整设置" }).click();
    await wizard.getByText("本地运行时").waitFor();
    await wizard.getByText("Git 环境").waitFor();
    await wizard.getByRole("button", { name: "开始配置" }).click();

    // Step 2: Appearance
    await wizard.getByText("选择外观与显示偏好").waitFor();
    await wizard.getByText("浅色", { exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    await wizard.getByText("深色", { exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    await wizard.getByRole("button", { name: "下一步" }).click();

    // Step 3: Agents
    await wizard.getByText("配置本机智能体与偏好").waitFor();
    await wizard.getByRole("radiogroup", { name: "默认智能体" }).getByText("Flow Mock", { exact: true }).click();
    await wizard.getByRole("button", { name: "下一步" }).click();

    // Step 4: Terminal (Windows)
    if (process.platform === "win32") {
      await wizard.getByText("选择默认终端 Shell").waitFor();
      await wizard.getByText("自动选择（推荐）").waitFor();
      await wizard.getByRole("button", { name: "下一步" }).click();
    }

    // Step 5: Project
    await wizard.getByText("添加你的第一个项目").waitFor();
    await wizard.getByPlaceholder("输入 Git 仓库或文件夹的绝对路径").fill(repo);
    await wizard.getByRole("button", { name: "添加路径" }).click();
    await wizard.getByText("已添加到 Flow 的项目（1）").waitFor();
    await wizard.getByRole("button", { name: "下一步" }).click();

    // Step 6: Ready
    await wizard.getByText("一切准备就绪").waitFor();
    await wizard.getByRole("button", { name: "进入 Flow 工作台" }).click();
    await wizard.waitFor({ state: "hidden" });

    // Confirm persisted onboardingDone and opened project
    const persisted = await page.evaluate(() => JSON.parse(localStorage.getItem("flow.workbench.v1") || "{}"));
    assert.equal(persisted?.state?.prefs?.onboardingDone, true);
    assert.equal(server.store.getSnapshot().projects.length, 1);
    assert.equal(server.store.getSnapshot().projects[0].name, "DemoApp");

    // Re-open onboarding via Application Menu and dismiss via Skip
    await page.getByRole("button", { name: "应用菜单" }).click();
    await page.getByRole("menuitem", { name: "开始引导" }).click();
    await wizard.waitFor();
    await wizard.getByRole("button", { name: "跳过引导" }).click();
    await wizard.waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);

    await app.close();
    app = null;

    // Second launch on same profile must NOT auto-open onboarding even when FLOW_TEST_ONBOARDING=1
    console.log("[onboarding-check] Relaunching same profile to confirm onboarding does not auto-reopen...");
    app = await electron.launch({
      executablePath: electronPath,
      args: [resolve("apps/desktop/dist-electron/main.cjs"), `--user-data-dir=${profileDir}`],
      env,
      timeout: 20000,
    });
    const secondPage = await app.firstWindow();
    secondPage.setDefaultTimeout(8000);
    await secondPage.getByRole("textbox", { name: "聊天输入框" }).waitFor();
    assert.equal(await secondPage.getByRole("dialog", { name: "Flow 首次引导" }).count(), 0);
    console.log("[onboarding-check] Onboarding wizard checks passed.");
  } finally {
    await app?.close().catch(() => {});
    await server.close();
    await cleanupTempDir(dir);
  }
}

async function testSplashPortConflictAndRetry() {
  const dir = mkdtempSync(join(tmpdir(), "flow-splash-check-"));
  const profileDir = join(dir, "profile");
  const dataDir = join(dir, "runtime");

  // Occupy a local port with a non-Flow HTTP server first.
  const blocker = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("occupied-by-other-service");
  });
  const port = await bindTestPort(blocker);
  let blockerClosed = false;
  let app;

  try {
    const env = {
      ...process.env,
      FLOW_NODE_BINARY: process.execPath,
      FLOW_SERVER_PORT: String(port),
      FLOW_DATA_DIR: dataDir,
      FLOW_E2E: "1",
      FLOW_TEST_SPLASH: "1",
    };
    delete env.FLOW_SERVER_URL;
    delete env.FLOW_RENDERER_URL;
    delete env.FLOW_SMOKE_TEST;
    delete env.ELECTRON_RUN_AS_NODE;

    console.log(`[onboarding-check] Testing Splash port-in-use diagnostics & retry on port ${port}...`);
    app = await electron.launch({
      executablePath: electronPath,
      args: [resolve("apps/desktop/dist-electron/main.cjs"), `--user-data-dir=${profileDir}`],
      env,
      timeout: 20000,
    });

    const splashPage = await app.firstWindow();
    splashPage.setDefaultTimeout(10000);
    await splashPage.getByRole("heading", { name: `本地端口 ${port} 已被占用` }).waitFor();
    await splashPage.getByRole("button", { name: "复制诊断信息" }).click();
    await splashPage.getByText("已复制诊断信息").waitFor();

    // Release the occupied port and click Retry inside Splash
    await new Promise(resolve => blocker.close(resolve));
    blockerClosed = true;
    await pause(150);

    const nextWindowPromise = app.waitForEvent("window", { timeout: 25000 });
    await splashPage.getByRole("button", { name: "重试启动" }).click();
    const mainPage = await nextWindowPromise;
    mainPage.setDefaultTimeout(15000);
    await mainPage.getByText("打开项目，开始聊天").waitFor();
    await mainPage.locator(".workspace .status-bar[data-connected=true]").waitFor();
    console.log("[onboarding-check] Splash diagnostics & retry recovery checks passed.");
  } finally {
    await app?.close().catch(() => {});
    if (!blockerClosed) {
      await new Promise(resolve => blocker.close(resolve)).catch(() => {});
    }
    await cleanupTempDir(dir);
  }
}

await testOnboardingWizardFlow(true);
await testOnboardingWizardFlow();
await testSplashPortConflictAndRetry();
console.log("All Flow startup & onboarding checks passed!");
