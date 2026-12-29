import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

// Run after npm run build. Use a private checkout, runtime, profile and clipboard.
const fixture = mkdtempSync(join(tmpdir(), "flow-explorer-"));
const project = join(fixture, "Flow");
const workspace = path => join(project, path);
const disk = path => readFileSync(workspace(path), "utf8");
let server, app;
try {
  mkdirSync(workspace("src/nested"), { recursive: true });
  writeFileSync(workspace("src/first.md"), "original");
  writeFileSync(workspace("src/occupied.md"), "keep");
  writeFileSync(workspace("src/nested/second.ts"), "second");
  const git = (...args) => execFileSync("git", args, { cwd: project, stdio: "pipe", windowsHide: true });
  git("init", "-b", "main");
  git("add", ".");
  const reservation = createServer();
  const port = await bindTestPort(reservation);
  await new Promise(resolve => reservation.close(resolve));
  server = await createFlowServer({ port, dataDir: join(fixture, "runtime") });
  server.sessions.createSession = () => assert.fail("No agent should start in file tree checks");
  await server.executeCommand({ type: "project.import", repoPath: project });
  const env = { ...process.env, FLOW_SERVER_URL: "http://127.0.0.1:" + port, FLOW_E2E: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, env, timeout: 20000,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(fixture, "profile")],
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8500);
  const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
  const menu = name => page.getByRole("menuitem", { name });
  const row = path => page.locator(".tree-entry .file-row").and(page.getByTitle(path, { exact: true }));
  const dialog = page.getByRole("dialog");
  const editor = page.locator(".cm-content");
  const press = key => page.keyboard.press(key);
  const fill = async (value, accept) => {
    await dialog.getByRole("textbox").fill(value);
    await button(accept, dialog).click();
  };
  const edit = async text => {
    await editor.focus();
    await press("Control+End");
    await page.keyboard.insertText(text);
    await editor.filter({ hasText: text }).waitFor();
  };
  await page.getByRole("textbox", { name: "聊天输入框" }).waitFor();
  await page.evaluate(() => {
    window.copiedPaths = [];
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async text => { window.copiedPaths.push(text); },
    } });
  });
  await press("Control+Shift+e");
  console.log("Checking row menus, keyboard access and both path formats");
  await row("src").click({ button: "right" });
  await menu("复制相对路径").click();
  assert.equal(await row("src").getAttribute("aria-expanded"), "false");
  await row("src").click();
  const first = row("src/first.md");
  await first.hover();
  await button("更多操作 · src/first.md").click();
  await menu("复制绝对路径").waitFor();
  await button("更多操作 · src/first.md").click();
  await page.getByRole("menu").waitFor({ state: "detached" });
  await button("更多操作 · src/first.md").click();
  await menu("复制绝对路径").click();
  assert.deepEqual(await page.evaluate(() => window.copiedPaths), ["src", workspace("src/first.md")]);
  assert.equal(await editor.count(), 0);
  await first.click({ button: "right" });
  assert.equal(await menu("删除").count(), 0);
  await press("Escape");
  assert.ok(await first.evaluate(el => el === document.activeElement));

  console.log("Checking conflicts, a dirty file rename, undo, redo and directory drafts");
  await first.click();
  await edit(" 未保存一");
  await first.focus();
  await press("F2");
  assert.equal(await dialog.getByRole("textbox").inputValue(), "first.md");
  assert.equal(await dialog.getByRole("textbox").evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), "first");
  await fill("occupied.md", "重命名");
  await dialog.getByRole("alert").filter({ hasText: "已存在" }).waitFor();
  await fill("../outside.md", "重命名");
  await dialog.getByRole("alert").filter({ hasText: "不能包含路径" }).waitFor();
  assert.equal(disk("src/occupied.md"), "keep");
  assert.equal(disk("src/first.md"), "original");
  assert.equal(existsSync(workspace("outside.md")), false);
  await fill("第一份.md", "重命名");
  await page.locator(".editor-header").getByText("src/第一份.md", { exact: true }).waitFor();
  await row("src/第一份.md").waitFor();
  await first.waitFor({ state: "detached" });
  await editor.filter({ hasText: "未保存一" }).waitFor();
  assert.equal(disk("src/第一份.md"), "original");
  await editor.focus();
  await press("Control+z");
  await page.locator(".modified").waitFor({ state: "hidden" });
  await press("Control+y");
  await editor.filter({ hasText: "未保存一" }).waitFor();
  await row("src/nested").click();
  await row("src/nested/second.ts").click();
  await editor.filter({ hasText: "second" }).waitFor();
  await edit(" 未保存二");
  await row("src").click({ button: "right" });
  await menu("重命名").click();
  await fill("笔记", "重命名");
  await row("笔记/nested/second.ts").waitFor();
  await page.locator(".editor-header").filter({ hasText: "笔记/nested/second.ts" }).waitFor();
  await editor.filter({ hasText: "未保存二" }).waitFor();
  assert.equal(await page.locator(".modified").count(), 2);
  assert.equal(existsSync(workspace("src")), false);
  assert.equal(disk("笔记/nested/second.ts"), "second");
  assert.equal(disk("笔记/第一份.md"), "original");
  assert.doesNotMatch(await page.evaluate(() => localStorage.getItem("flow.workbench.v1")), /未保存|file:src\//);
  await editor.focus();
  await press("Control+s");
  await page.locator(".tab[aria-selected=true] .modified").waitFor({ state: "hidden" });
  assert.equal(disk("笔记/nested/second.ts"), "second 未保存二");
  await page.getByRole("tab").filter({ hasText: "第一份.md" }).click();
  await editor.filter({ hasText: "未保存一" }).waitFor();
  await editor.focus();
  await press("Control+s");
  await page.locator(".modified").waitFor({ state: "hidden" });
  assert.equal(disk("笔记/第一份.md"), "original 未保存一");
  assert.equal(existsSync(workspace("src")), false);

  console.log("Checking toolbar, empty area and nested folder actions across refresh and reload");
  await button("新建目录").click();
  await fill("文档/空目录", "创建目录");
  await row("文档/空目录").waitFor();
  await row("文档/空目录").click({ button: "right" });
  await menu("新建文件").click();
  await fill("新章节/段落.md", "创建文件");
  await row("文档/空目录/新章节/段落.md").waitFor();
  assert.equal(disk("文档/空目录/新章节/段落.md"), "");
  const area = page.locator(".inspector-scroll");
  const bounds = await area.boundingBox();
  await area.click({ button: "right", position: { x: 8, y: bounds.height - 12 } });
  assert.equal(await page.getByRole("menuitem").count(), 2);
  await menu("新建目录").click();
  await fill("保留空目录", "创建目录");
  await row("保留空目录").waitFor();
  await button("刷新资源管理器").click();
  await page.reload();
  await row("保留空目录").waitFor();
  // On Windows, a hidden Electron window can stop producing frames on reload
  // until its viewport changes. Exercise the narrower inspector as well.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1160, 720));
  await page.waitForFunction(() => Math.abs(innerWidth - 1160) < 2);
  for (let i = 0; i < 230; i++) mkdirSync(workspace("bulk/" + i), { recursive: true });
  await button("新建目录").click();
  await fill("bulk/zz-last", "创建目录");
  await row("bulk/zz-last").waitFor();
  assert.ok(await row("bulk/zz-last").evaluate(el => {
    const area = el.closest(".inspector-scroll").getBoundingClientRect();
    const bounds = el.getBoundingClientRect();
    return bounds.top >= area.top && bounds.bottom <= area.bottom;
  }));
  await button("显示更多…").waitFor();
  await page.getByLabel("筛选文件").fill("第一份");
  await row("笔记/第一份.md").waitFor();
  assert.equal(await row("src/first.md").count(), 0);
  await press("Control+Shift+f");
  await page.getByLabel("搜索文件内容").fill("未保存一");
  await page.getByRole("tree", { name: "正文搜索结果" })
    .getByRole("treeitem", { name: /^笔记\/第一份\.md，/ }).click();
  await editor.filter({ hasText: "original 未保存一" }).waitFor();
  assert.equal(await page.getByRole("tab").filter({ hasText: "第一份.md" }).count(), 1);
  assert.equal(server.store.getSnapshot().agentSessions.length, 0);
  assert.deepEqual(errors, []);
  console.log("Flow explorer checks passed");
} finally {
  await app?.close().catch(() => {});
  await server?.close();
  rmSync(fixture, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
