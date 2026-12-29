import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";
import { createFlowServer } from "../apps/server/dist/server.js";
import { isolateCli } from "./fixtures/isolatedCli.mjs";
import { bindTestPort } from "./test-port.mjs";

// Run after building, on Windows with PowerShell, CMD and Git for Windows.
// Never alter an installed executable to simulate a stale selection.
assert.equal(process.platform, "win32");
const root = mkdtempSync(join(tmpdir(), "flow-terminal-shell-"));
const project = join(root, "Shell Workspace");
mkdirSync(project);
isolateCli(root, {
  GIT_CEILING_DIRECTORIES: root, CODEX_HOME: join(root, "codex"),
  POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off",
});
let server, app;
async function until(test, message) {
  const deadline = Date.now() + 15_000;
  while (!await test()) {
    if (Date.now() > deadline) throw new Error(message);
    await pause(50);
  }
}
try {
  const reservation = createServer();
  const port = await bindTestPort(reservation);
  await new Promise(resolve => reservation.close(resolve));
  server = await createFlowServer({ port, dataDir: join(root, "data") });
  const createAgent = server.sessions.createSession.bind(server.sessions);
  server.sessions.createSession = request => {
    assert.equal(request.providerId, "mock", "Only Flow Mock can run here");
    return createAgent(request);
  };
  await server.executeCommand({ type: "project.import", repoPath: project });
  const { shells } = await server.executeCommand({ type: "terminal.shells" });
  const paths = Object.fromEntries(shells.map(row => [row.id, row.path]));
  for (const id of ["powershell", "cmd", "git-bash"]) assert.ok(paths[id], "Missing prerequisite: " + id);
  const errors = [];
  const openApp = async () => {
    app = await electron.launch({
      executablePath: electronPath, timeout: 25_000,
      args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile"),
        "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
      env: { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port },
    });
    const window = await app.firstWindow();
    // A minimized Windows desktop can stop producing compositor frames between
    // restarts. Keep this hidden test window painting for Playwright's checks.
    await app.evaluate(({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      contents.setBackgroundThrottling(false);
      const paint = setInterval(() => contents.invalidate(), 50);
      contents.once("destroyed", () => clearInterval(paint));
    });
    window.setDefaultTimeout(12_000);
    window.on("pageerror", error => errors.push(error.message));
    await window.getByRole("textbox", { name: "聊天输入框" }).waitFor();
    await window.evaluate(() => document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(() => done()))));
    return window;
  };
  let page = await openApp();
  const button = name => page.getByRole("button", { name, exact: true });
  const menu = name => page.getByRole("menuitem", { name });
  const press = key => page.keyboard.press(key);
  const selector = () => page.getByRole("combobox", { name: "默认 Shell" });
  let select = selector();
  const openSettings = async () => {
    await button("新标签页").click();
    await menu("设置默认 Shell").click();
    await select.locator("option[value=cmd]").waitFor({ state: "attached" });
  };
  const terminals = () => server.ptys.listSessions();
  const launch = async (id, action) => {
    const count = terminals().length;
    await action();
    await until(() => terminals().length === count + 1, "No new terminal for " + id);
    const created = terminals().at(-1);
    assert.equal(created.shell, paths[id]);
    assert.equal(created.status, "running");
    return created;
  };
  const verify = async (record, command, file) => {
    await until(() => server.ptys.getScrollback(record.id).length, "Shell did not start");
    server.ptys.write(record.id, command + "\r");
    const result = join(project, file);
    await until(() => {
      try {
        return readFileSync(result, "utf8").trim() === record.id;
      } catch (error) {
        // Windows PowerShell may still hold an exclusive lock during Set-Content.
        if (error.code === "ENOENT" || error.code === "EBUSY") return false;
        throw error;
      }
    }, "The shell did not write its own terminal ID in the worktree: " + file);
  };

  console.log("Checking default selection, restart and one-time overrides");
  await press("Control+,");
  await page.getByRole("textbox", { name: "搜索设置" }).fill("Git Bash");
  await button("终端").click();
  await select.locator("option[value=cmd]").waitFor({ state: "attached" });
  assert.equal(await select.inputValue(), "");
  await select.selectOption("cmd");
  await button("关闭设置").click();
  await app.close();
  page = await openApp();
  select = selector();
  await openSettings();
  assert.equal(await select.inputValue(), "cmd");
  await button("关闭设置").click();
  const first = await launch("cmd", () => press("Control+t"));
  await page.getByRole("tab", { name: "终端 · CMD" }).waitFor();
  await verify(first, "echo %FLOW_TERMINAL_ID%>first.txt", "first.txt");
  await button("新标签页").click();
  await menu(/CMD.*默认/).waitFor();
  const ps = await launch("powershell", () => menu("PowerShell").click());
  await verify(ps, "$env:FLOW_TERMINAL_ID | Set-Content -Encoding ascii ps.txt", "ps.txt");
  await launch("cmd", () => press("Alt+Shift+d"));
  await page.locator(".vertical .pane").nth(1).waitFor();
  await press("Control+w");
  await button("关闭终端").click();
  await page.locator(".vertical").waitFor({ state: "hidden" });
  await launch("cmd", () => press("Control+Alt+a"));
  await button("隐藏浮动终端").click();

  console.log("Checking isolated Flow Mock and Git Bash in a path with spaces");
  await button("新标签页").click();
  await button("Flow Mock CLI").click();
  await until(() => terminals().some(t => t.linkedAgentSessionId && /^(pwsh|powershell)\.exe$/i.test(t.shell) &&
    server.ptys.getScrollback(t.id).includes("mock-cli>")), "Mock CLI inherited the ordinary shell or failed to start");
  await button("新标签页").click();
  const git = await launch("git-bash", () => menu("Git Bash").click());
  await verify(git, 'echo "$FLOW_TERMINAL_ID" > git.txt', "git.txt");
  await openSettings();
  assert.equal(await select.inputValue(), "cmd");
  await select.selectOption("git-bash");
  await button("关闭设置").click();
  await verify(first, "echo %FLOW_TERMINAL_ID%>still-running.txt", "still-running.txt");
  assert.equal(terminals().find(t => t.id === first.id).pid, first.pid);

  console.log("Checking stale default, repair and re-detection without touching running shells");
  const count = terminals().length;
  const previous = { PATH: process.env.PATH, ProgramFiles: process.env.ProgramFiles };
  const hideGit = () => {
    process.env.ProgramFiles = root;
    process.env.PATH = [dirname(process.execPath), dirname(paths.cmd), dirname(paths.powershell)].join(";");
  };
  hideGit();
  await press("Control+t");
  await button("修复 Shell").click();
  await button("恢复自动选择").waitFor();
  assert.equal(terminals().length, count);
  assert.equal(await select.inputValue(), "git-bash");
  assert.ok(await select.locator("option[value=git-bash]").isDisabled());
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setContentSize(780, 510);
    win.webContents.setZoomFactor(1.5);
  });
  await page.waitForFunction(() => innerWidth < 540);
  const rows = page.locator(".terminal-shell-pref");
  assert.deepEqual(await rows.locator("h3").allTextContents(), ["默认 Shell", "程序路径", "Flow CLI"]);
  assert.ok(await rows.evaluateAll(items => items.every(row =>
    row.scrollWidth <= row.clientWidth + 1 && row.querySelector("p").clientWidth >= 160)));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await button("关闭设置").click();
  await button("新标签页").click();
  await menu("修复默认 Shell").waitFor();
  assert.equal(await menu("Git Bash").count(), 0);
  await menu("修复默认 Shell").click();
  await button("恢复自动选择").waitFor();
  Object.assign(process.env, previous);
  await button("重新检测").click();
  await until(() => select.locator("option[value=git-bash]").isEnabled(), "Git Bash not detected after repair");
  assert.equal(await select.inputValue(), "git-bash");
  await button("关闭设置").click();
  await launch("git-bash", () => press("Control+t"));
  assert.equal(terminals().find(t => t.id === git.id).pid, git.pid);
  hideGit();
  await button("新标签页").click();
  await menu("修复默认 Shell").click();
  await button("恢复自动选择").click();
  assert.equal(await select.inputValue(), "");
  Object.assign(process.env, previous);
  await launch("powershell", () => button("新建终端").click());
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.deepEqual(errors, []);
  console.log("Flow terminal shell checks passed");
} finally {
  await app?.close().catch(() => {});
  await server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}
