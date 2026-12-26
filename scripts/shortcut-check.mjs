// Run after npm run build. All input goes to a hidden test window, a loopback
// preview and a temporary PTY running just a Node fixture, never a user's CLI.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

const dir = mkdtempSync(join(tmpdir(), "flow-shortcuts-"));
const project = join(dir, "Flow");
mkdirSync(project);
const otherProject = join(dir, "Notes");
mkdirSync(otherProject);
const file = join(project, "notes.md");
writeFileSync(file, "# 示例\n");
const fixture = createServer((_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end("<title>本地快捷键测试</title><input autofocus><p>离线预览</p>");
});
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(dir, "runtime") });
server.sessions.createSession = () => assert.fail("This check must not start an agent");
const start = server.ptys.createSession.bind(server.ptys);
server.ptys.createSession = options => start({
  ...options, executable: { file: process.execPath, args: ["-e", "console.log('FLOW_SHORTCUTS'); process.stdin.resume()"] },
});
let app;
try {
  const previewPort = await bindTestPort(fixture);
  const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath: project });
  await server.executeCommand({ type: "project.import", repoPath: otherProject });
  const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  const errors = [];
  const launch = async () => {
    await app?.close();
    app = await electron.launch({
      executablePath: electronPath, env,
      args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(dir, "profile"),
        "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(8500);
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1460, 920));
    const composer = page.getByLabel("聊天输入框");
    await composer.waitFor();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    const search = page.getByLabel("搜索内容", { exact: true });
    return { page, composer, settings, search };
  };
  // Persist an existing workbench with layouts and a separate send preference, but no overrides.
  const legacy = await launch();
  await legacy.page.evaluate(() => {
    const value = JSON.parse(localStorage.getItem("flow.workbench.v1"));
    delete value.state.prefs.shortcuts;
    value.state.prefs.sendWithMod = true;
    localStorage.setItem("flow.workbench.v1", JSON.stringify(value));
  });
  let { page, composer, settings, search } = await launch();
  const press = chord => page.keyboard.press(chord);
  const button = name => page.getByRole("button", { name, exact: true });
  const prefs = () => page.evaluate(() => JSON.parse(localStorage.getItem("flow.workbench.v1")).state.prefs);
  const keys = async () => (await prefs()).shortcuts;
  const recorder = name => button("录制「" + name + "」的快捷键");
  const record = async (name, chord) => {
    await recorder(name).click();
    await press(chord);
    assert.equal(await recorder(name).getAttribute("aria-pressed"), "false", name);
  };
  const ime = () => page.evaluate(() => {
    const input = document.activeElement;
    const dispatch = options => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...options });
      if (!input.dispatchEvent(event)) throw new Error("An IME key was consumed: " + event.code);
    };
    const chord = { code: "KeyK", key: "K", ctrlKey: true, shiftKey: true };
    for (const flags of [{ isComposing: true }, { keyCode: 229 }, { key: "Process" }]) {
      dispatch({ ...chord, ...flags });
    }
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "zhong" }));
    dispatch(chord);
    dispatch({ code: "Digit2", key: "2", ctrlKey: true, shiftKey: true });
    dispatch({ code: "ArrowDown", key: "ArrowDown" });
    dispatch({ code: "Enter", key: "Enter", ctrlKey: true });
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中" }));
  });
  const shot = async name => {
    if (!process.argv.includes("--screenshots")) return;
    mkdirSync("output/playwright", { recursive: true });
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const png = await app.evaluate(async ({ BrowserWindow }) => {
      const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
      return image.toPNG().toString("base64");
    });
    writeFileSync("output/playwright/shortcuts-" + name + ".png", Buffer.from(png, "base64"));
  };
  await composer.click();
  await press("Control+/");
  await button("自定义快捷键").click();
  await recorder("搜索所有内容").waitFor();
  await shot("default");
  console.log("Checking recorder focus, conflicts, IME, clears and reset conflicts");
  await recorder("搜索所有内容").click();
  await ime();
  assert.equal(await recorder("搜索所有内容").getAttribute("aria-pressed"), "true");
  await press("a");
  await settings.getByRole("alert").filter({ hasText: "请同时按下 Ctrl 或 Alt" }).waitFor();
  await press("Control+p");
  await settings.getByRole("alert").filter({ hasText: "按名称打开文件" }).waitFor();
  await shot("conflict");
  await press("Control+w");
  await settings.getByRole("alert").filter({ hasText: "关闭标签" }).waitFor();
  await press("Escape");
  assert.equal(await recorder("搜索所有内容").innerText(), "Ctrl+K");
  await button("清除「新建终端」的快捷键").click();
  await record("搜索所有内容", "Control+t");
  await button("恢复「新建终端」的默认值").click();
  await settings.getByRole("alert").filter({ hasText: "搜索所有内容" }).waitFor();
  assert.equal((await keys()).newTerminal, null);
  await record("搜索所有内容", "Control+Shift+k");
  await record("保存文件", "Control+Shift+s");
  await record("查找", "Control+Shift+l");
  await record("按序切换工作区", "Control+Shift+3");
  await record("上一个工作区", "Control+Shift+PageUp");
  await record("下一个工作区", "Control+Shift+PageDown");
  await record("最近标签", "Control+Shift+r");
  await record("反向切换最近标签", "Control+Shift+x");
  await record("复制终端选区", "F8");
  await record("粘贴到终端", "F9");
  for (const name of ["终端全选", "添加评审意见", "聚焦浏览器地址栏"]) await record(name, "Control+Shift+y");
  await press("Control+Shift+l");
  const filter = settings.getByLabel("搜索快捷键");
  assert.ok(await filter.evaluate(el => document.activeElement === el));
  await filter.fill("Ctrl+Shift+Y");
  assert.equal(await settings.locator(".shortcut-row").count(), 3);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(810, 560));
  await page.waitForFunction(() => innerWidth <= 810);
  assert.ok(await page.locator(".settings-scroll").evaluate(el => el.scrollWidth <= el.clientWidth));
  await shot("compact");
  await press("Escape");
  assert.equal(await filter.inputValue(), "");
  await recorder("网页前进").click();
  await press("Control+Shift+k");
  const warning = settings.getByRole("alert").filter({ hasText: "搜索所有内容" });
  await warning.waitFor();
  assert.ok(await warning.evaluate(el => {
    const container = el.closest(".settings-scroll");
    const rect = container.getBoundingClientRect();
    const tools = container.querySelector(".shortcut-tools").getBoundingClientRect();
    return Math.abs(tools.top - rect.top) <= 1 && el.getBoundingClientRect().bottom <= rect.bottom + 1;
  }));
  await shot("compact-conflict");
  await press("Escape");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1460, 920));
  await press("Escape");
  await settings.waitFor({ state: "hidden" });
  ({ page, composer, settings, search } = await launch());
  assert.equal((await prefs()).sendWithMod, true);
  assert.equal((await keys()).newTerminal, null);
  assert.equal((await keys()).review, "Ctrl+Shift+KeyY");

  console.log("Checking the app menu, tooltips, old keys, popups and live commands");
  await composer.click();
  await ime();
  await press("Control+k");
  await press("Control+t");
  assert.equal(await search.count(), 0);
  assert.equal(server.ptys.listSessions().length, 0);
  assert.equal(await page.locator(".search-button").getAttribute("title"), "搜索所有内容 (Ctrl+Shift+K)");
  await button("应用菜单").click();
  const item = name => page.getByRole("menuitem").filter({ hasText: name });
  assert.equal(await item("搜索所有内容").locator("kbd").innerText(), "Ctrl ⇧ K");
  assert.equal(await item("新建终端").locator("kbd").count(), 0);
  await press("Control+Shift+k");
  assert.equal(await search.count(), 0);
  await press("Escape");
  await press("Control+Shift+k");
  await search.waitFor();
  await search.fill("新建浏览器标签");
  await ime();
  assert.equal(await search.inputValue(), "新建浏览器标签");
  await press("Control+b");
  assert.ok(await page.locator(".sidebar").isVisible());
  await press("Escape");
  await press("Control+,");
  await settings.getByRole("button", { name: "键盘快捷键" }).click();
  await button("恢复「新建终端」的默认值").click();
  await press("Escape");
  await settings.waitFor({ state: "hidden" });

  console.log("Checking remapped workspace and tab navigation");
  const visible = await page.locator(".wt-top").evaluateAll(rows => rows.map(row => row.dataset.worktree));
  assert.equal(visible.length, 2);
  const selected = id => page.locator('.wt-top[data-worktree="' + id + '"][aria-current="page"]');
  await press("Control+Shift+2");
  await selected(visible[1]).waitFor();
  await press("Control+1");
  assert.ok(await selected(visible[1]).isVisible());
  await press("Control+Shift+PageUp");
  await selected(visible[0]).waitFor();
  await press("Control+Shift+PageDown");
  await selected(visible[1]).waitFor();
  await page.locator('.wt-top[data-worktree="' + mainWorktree.id + '"]').click();
  await selected(mainWorktree.id).waitFor();

  console.log("Checking CodeMirror save, search and review bindings");
  await press("Control+p");
  await search.fill("notes.md");
  await page.getByRole("option").filter({ hasText: "notes.md" }).click();
  const editor = page.locator(".cm-content");
  await editor.focus();
  await press("Control+Tab");
  assert.ok(await editor.isVisible());
  await press("Control+Shift+r");
  await composer.waitFor();
  await press("Control+Shift+x");
  await editor.focus();
  await page.keyboard.insertText("修改\n");
  await page.locator(".modified").waitFor();
  await press("Control+s");
  assert.ok(await page.locator(".modified").isVisible());
  await press("Control+Shift+s");
  await page.locator(".modified").waitFor({ state: "hidden" });
  assert.match(readFileSync(file, "utf8"), /修改/);
  await press("Control+f");
  assert.equal(await page.locator(".cm-search").count(), 0);
  await press("Control+Shift+l");
  await page.locator(".cm-search").waitFor();
  await press("Escape");
  await editor.focus();
  await press("Control+Shift+a");
  assert.equal(await page.getByRole("dialog").count(), 0);
  await press("Control+Shift+y");
  await page.getByRole("dialog").filter({ hasText: "评审意见" }).waitFor();
  await press("Escape");
  await press("Control+w");
  await composer.waitFor();

  console.log("Checking xterm in an isolated PTY");
  await press("Control+t");
  const terminal = page.locator(".xterm-helper-textarea");
  await terminal.focus();
  await page.locator(".xterm-rows").filter({ hasText: "FLOW_SHORTCUTS" }).waitFor();
  // Exercise the clipboard actions without reading or replacing system contents.
  await page.evaluate(() => {
    window.testClipboard = { reads: 0, text: "" };
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async value => { window.testClipboard.text = value; },
      readText: async () => { window.testClipboard.reads++; return "offline"; },
    } });
  });
  await press("Control+Shift+a");
  assert.equal(await page.locator(".xterm-selection > div").count(), 0);
  await press("Control+Shift+y");
  await page.locator(".xterm-selection > div").first().waitFor();
  await press("F8");
  assert.match(await page.evaluate(() => window.testClipboard.text), /FLOW_SHORTCUTS/);
  await press("F9");
  assert.equal(await page.evaluate(() => window.testClipboard.reads), 1);
  await press("Control+Shift+l");
  await page.getByPlaceholder("查找终端输出").waitFor();
  await press("Escape");
  await press("Control+w");
  await button("关闭终端").click();
  await composer.waitFor();

  console.log("Checking a real preview guest and its host input filter");
  await press("Control+Shift+b");
  const address = page.getByLabel("网址", { exact: true });
  await address.fill("http://127.0.0.1:" + previewPort);
  await press("Enter");
  await page.getByRole("tab", { name: "本地快捷键测试" }).waitFor();
  const guestId = await page.locator("webview").evaluate(el => el.getWebContentsId());
  const guestKey = (keyCode, modifiers) => app.evaluate(({ webContents }, { guestId, keyCode, modifiers }) => {
    const guest = webContents.fromId(guestId);
    guest.focus();
    guest.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    guest.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  }, { guestId, keyCode, modifiers });
  await page.evaluate(() => {
    window.forwardedCodes = [];
    window.stopObserving = window.flowDesktop.onPreviewShortcut(key => window.forwardedCodes.push(key.code));
  });
  await guestKey("A", []);
  await guestKey("L", ["control"]);
  await guestKey("S", ["control", "shift"]);
  await guestKey("Y", ["control", "shift"]);
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "网址");
  await guestKey("K", ["control", "shift"]);
  await search.waitFor();
  await guestKey("Y", ["control", "shift"]);
  await page.waitForFunction(() => window.forwardedCodes.length === 3);
  assert.ok(await search.isVisible());
  assert.equal(await address.evaluate(el => el === document.activeElement), false);
  await press("Escape");
  await press("Control+Shift+d");
  await page.locator('.pane.focused[aria-label="窗格 2"] input[aria-label="网址"]').waitFor();
  await guestKey("Y", ["control", "shift"]);
  await page.waitForFunction(() => document.activeElement?.matches('.pane.focused[aria-label="窗格 1"] input[aria-label="网址"]'));
  await press("Control+]");
  await page.locator('.pane.focused[aria-label="窗格 2"]').waitFor();
  await press("Control+w");
  await page.waitForFunction(() => document.querySelectorAll(".pane").length === 1);
  await press("Control+,");
  await settings.getByRole("button", { name: "键盘快捷键" }).click();
  await button("恢复「聚焦浏览器地址栏」的默认值").click();
  await press("Escape");
  await settings.waitFor({ state: "hidden" });
  assert.equal(await address.getAttribute("title"), "网址 (Ctrl+L)");
  await guestKey("Y", ["control", "shift"]);
  await guestKey("L", ["control"]);
  await page.waitForFunction(() => window.forwardedCodes.at(-1) === "KeyL");
  assert.deepEqual(await page.evaluate(() => {
    window.stopObserving();
    return window.forwardedCodes;
  }), ["KeyY", "KeyK", "KeyY", "KeyY", "KeyL"]);
  await press("Control+w");
  await composer.waitFor();
  await press("Control+,");
  await settings.getByRole("button", { name: "键盘快捷键" }).click();
  await button("恢复全部默认值").click();
  await button("确认恢复").click();
  assert.deepEqual(await keys(), {});
  assert.equal((await prefs()).sendWithMod, true);
  await press("Escape");
  await button("应用菜单").click();
  assert.equal(await item("搜索所有内容").locator("kbd").innerText(), "Ctrl K");
  assert.equal(await item("新建终端").locator("kbd").innerText(), "Ctrl T");
  await press("Escape");
  await press("Control+k");
  await search.waitFor();
  assert.deepEqual(errors, []);
  console.log("Flow shortcut checks passed");
} finally {
  await app?.close().catch(() => {});
  fixture.closeAllConnections();
  await new Promise(resolve => fixture.close(resolve));
  await server.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 160 });
}
