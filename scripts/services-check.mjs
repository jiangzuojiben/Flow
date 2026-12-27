import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { isolateCli } from "./fixtures/isolatedCli.mjs";
import { bindTestPort } from "./test-port.mjs";

// Real listeners below two different terminal roots. Keep the roots alive
// after their server stops so removal must come from the listener table.
const root = mkdtempSync(join(tmpdir(), "flow-services-"));
isolateCli(root, { GIT_CEILING_DIRECTORIES: root });
const runtime = await createFlowServer({ port: 0, dataDir: join(root, "runtime") });
const serverUrl = "http://127.0.0.1:" + runtime.port;
let unexpected = 0;
const outside = createServer((_req, res) => { unexpected++; res.end(); });
const replacement = createServer((_req, res) => { unexpected++; res.end(); });
const errors = [];
let app;
async function until(test, message) {
  const deadline = Date.now() + 12000;
  while (!await test()) {
    if (Date.now() > deadline) throw new Error(message);
    await pause(60);
  }
}

async function project(name) {
  const cwd = join(root, name);
  mkdirSync(cwd);
  const { mainWorktree } = await runtime.executeCommand({ type: "project.import", repoPath: cwd });
  writeFileSync(join(cwd, "dev.mjs"), `
    import { spawn } from "node:child_process";
    import { existsSync, writeFileSync } from "node:fs";
    import { createServer } from "node:http";
    import { bindTestPort } from "${new URL("./test-port.mjs", import.meta.url).href}";
    if (!process.argv[2]) {
      spawn(process.execPath, ["dev.mjs", "serve"], { stdio: "inherit" });
      process.stdin.resume();
    } else {
      const service = createServer((_req, res) => {
        writeFileSync("visited", "1");
        res.setHeader("Content-Type", "text/html");
        res.end("<title>${name}</title><script>if (window.flowDesktop || window.require) document.title='unsafe'</script>");
      });
      writeFileSync("port", String(await bindTestPort(service)));
      const timer = setInterval(() => {
        if (!existsSync("stop")) return;
        clearInterval(timer);
        service.closeAllConnections();
        service.close(() => writeFileSync("stopped", "1"));
      }, 50);
    }
  `);
  const terminal = runtime.ptys.createSession({
    worktreeId: mainWorktree.id, cwd, title: name + " dev",
    executable: { file: process.execPath, args: ["dev.mjs"], env: process.env },
  });
  await until(() => existsSync(join(cwd, "port")), "Fixture did not listen");
  const port = Number(readFileSync(join(cwd, "port"), "utf8"));
  return {
    id: mainWorktree.id, name, port, terminal, visited: () => existsSync(join(cwd, "visited")),
    stop: async () => {
      writeFileSync(join(cwd, "stop"), "");
      await until(() => existsSync(join(cwd, "stopped")), "Fixture did not stop");
    },
  };
}

try {
  const unknownPort = await bindTestPort(outside);
  const projects = [await project("Alpha"), await project("Beta")];
  const scan = await runtime.executeCommand({ type: "services.list" });
  assert.equal(scan.services.length, 2);
  assert.ok(scan.unassignedPorts > 0);
  for (const p of projects) {
    const owner = scan.services.find(s => s.port === p.port);
    assert.equal(owner?.worktreeId, p.id);
    assert.equal(owner.terminalId, p.terminal.id);
    assert.notEqual(owner.pid, p.terminal.pid);
  }
  app = await electron.launch({
    executablePath: electronPath,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile")],
    env: { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: serverUrl },
  });
  const page = await app.firstWindow();
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(12000);
  const button = name => page.getByRole("button", { name, exact: true });
  const row = p => page.getByRole("button", { name: new RegExp("^预览 " + p.name + " .*:" + p.port + "$") });
  const selected = () => page.evaluate(() => localStorage.getItem("flow.selected"));
  const address = page.getByRole("textbox", { name: "网址" });
  await page.getByRole("tablist", { name: "工作区标签页" }).waitFor();
  const active = await selected();
  const first = projects.find(p => p.id === active);
  const other = projects.find(p => p.id !== active);
  await page.keyboard.press("Control+Shift+b");
  await row(first).waitFor();
  assert.equal(await row(other).count(), 0);
  await button("查看本地服务").click();
  await row(other).waitFor();
  const panel = page.getByRole("complementary", { name: "右侧边栏" });
  await panel.getByText(/无法确认工作区归属/).waitFor();
  if (process.argv.includes("--screenshots")) {
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    const png = await app.evaluate(async ({ BrowserWindow }) =>
      (await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG().toString("base64"));
    mkdirSync("output/playwright", { recursive: true });
    writeFileSync("output/playwright/services.png", Buffer.from(png, "base64"));
  }
  assert.match(await panel.locator("h3").first().innerText(), new RegExp(first.name));
  assert.doesNotMatch(await panel.innerText(), new RegExp(":(" + runtime.port + "|" + unknownPort + ")\\b"));
  assert.ok(projects.every(p => !p.visited()), "Discovery should not send requests");
  for (const p of [other, first]) {
    await row(p).click();
    await page.getByRole("tab", { name: p.name, exact: true }).waitFor();
    assert.equal(await selected(), p.id);
    assert.equal(await address.inputValue(), "http://127.0.0.1:" + p.port + "/");
    assert.equal(await page.locator("webview").getAttribute("partition"), "flow-preview-" + p.id);
    assert.ok(p.visited());
    assert.ok(!await page.evaluate(() => localStorage.getItem("flow.workbench.v1").includes("http://127.0.0.1:")));
  }
  await address.fill(serverUrl);
  await address.press("Enter");
  await page.getByRole("alert").filter({ hasText: "Flow 自身" }).waitFor();

  // Stop and rebind between displaying a row and verifying it on click.
  await row(other).waitFor();
  await page.route("**/api/command", async route => {
    const command = route.request().postDataJSON();
    if (command.type === "services.list" && command.fresh && !replacement.listening) {
      await other.stop();
      replacement.listen(other.port, "127.0.0.1");
      await once(replacement, "listening");
    }
    await route.continue();
  });
  await row(other).click();
  await panel.getByText(/服务已停止或归属已变更/).waitFor();
  assert.equal(await selected(), first.id);
  assert.equal(await row(other).count(), 0);
  await page.locator(`[data-worktree="${other.id}"]`).click();
  await page.getByRole("alert").filter({ hasText: "无法确认原服务" }).waitFor();
  assert.equal(await page.locator("webview").count(), 0, "A rebound listener must not load on workspace restore");
  await page.locator(`[data-worktree="${first.id}"]`).click();
  await page.locator("webview").waitFor({ state: "attached" });
  await button("关闭右侧边栏").click();
  await page.keyboard.press("Control+Shift+b");
  await row(first).click();
  await page.locator(".browser-pane:not([hidden]) webview").waitFor({ state: "attached" });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(810, 560));
  await page.waitForFunction(() => innerWidth < 980);
  await button("切换右侧边栏 (Ctrl+L)").click();
  await button("本地服务").click();
  await button("刷新本地服务").click();
  await row(first).click();
  await panel.waitFor({ state: "hidden" });
  await button("切换右侧边栏 (Ctrl+L)").click();
  await row(first).waitFor();
  await first.stop();
  await panel.getByText(/未发现本地服务/).waitFor();
  assert.equal(await panel.locator(".service-row").count(), 0);
  assert.ok(runtime.ptys.listSessions().every(t => t.status === "running"));
  assert.equal(unexpected, 0);
  assert.deepEqual(errors, []);
  console.log("Flow local services passed · two projects, isolated previews, protected port, rebind and automatic removal");
} finally {
  await app?.close().catch(() => {});
  for (const server of [outside, replacement]) {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
  await runtime.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}
