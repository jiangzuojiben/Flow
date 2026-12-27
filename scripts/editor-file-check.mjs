import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";
import { checkEditorHistory } from "./editor-history-check.mjs";

// Run after npm run build. Only a temporary project, private profile and Flow Mock are used.
const dir = mkdtempSync(join(tmpdir(), "flow-editor-check-"));
const output = resolve("output/playwright");
mkdirSync(output, { recursive: true });
const project = join(dir, "notes");
mkdirSync(project);
const path = "shared.md";
const file = join(project, path);
const lines = Array.from({ length: 350 }, (_, i) => "第 " + (i + 1) + " 行");
const write = text => writeFileSync(file, text.replace(/\r?\n/g, "\r\n"));
const read = () => readFileSync(file, "utf8");
write(lines.join("\n"));
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(dir, "runtime") });
let app;
try {
  const run = server.executeCommand;
  const { mainWorktree } = await run({ type: "project.import", repoPath: project });
  const { session } = await run({
    type: "session.create", worktreeId: mainWorktree.id, providerId: "mock",
    policy: "worktree_write", surface: "chat", title: "离线编辑",
  });
  const env = { ...process.env, FLOW_SERVER_URL: "http://127.0.0.1:" + port, FLOW_E2E: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, env,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(dir, "profile")],
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(12_000);
  const press = key => page.keyboard.press(key);
  const button = (name, parent = page) => parent.getByRole("button", { name, exact: true });
  const editor = page.locator(".editor-content .cm-content");
  const scroller = page.locator(".editor-content .cm-scroller");
  const dirty = page.locator(".modified");
  const banner = page.locator(".external-change");
  const modal = page.getByRole("dialog", { name: "对照外部更改" });
  const hidden = { state: "hidden" };
  const chat = page.getByRole("tab", { name: "离线编辑" });
  await chat.waitFor();
  await press("Control+p");
  await page.getByLabel("搜索内容").fill(path + ":160");
  await page.getByRole("option").filter({ hasText: path }).first().click();
  await editor.waitFor();

  console.log("Checking automatic refresh, selection and reading position");
  const line = editor.locator(".cm-line").filter({ hasText: "第 160 行" });
  await line.waitFor();
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await settle();
  await line.click();
  await press("Home");
  await press("Shift+End");
  await settle();
  const top = (await line.boundingBox()).y;
  assert.ok(await scroller.evaluate(el => el.scrollTop > 0));
  const selection = () => page.evaluate(() => getSelection()?.toString());
  assert.equal(await selection(), "第 160 行");
  lines[160] = "自动更新";
  write(["新插入的行", ...lines].join("\n"));
  await editor.getByText("自动更新").waitFor();
  await settle();
  assert.equal(await selection(), "第 160 行");
  assert.ok(Math.abs((await line.boundingBox()).y - top) < 3, "Reading position changed");
  assert.equal(await dirty.count(), 0);
  await chat.click();
  await editor.waitFor(hidden);
  lines[160] = "后台更新";
  write(["另加一行", "新插入的行", ...lines].join("\n"));
  await page.getByRole("tab", { name: path }).click();
  await editor.getByText("后台更新").waitFor();
  await settle();
  assert.equal(await selection(), "第 160 行");
  assert.ok(Math.abs((await line.boundingBox()).y - top) < 3, "Inactive tab lost its position");
  write(Array.from({ length: lines.length + 2 }, (_, i) => "Row-" + (i + 1)).join("\n"));
  const rewritten = editor.getByText("Row-162", { exact: true });
  await rewritten.waitFor();
  await settle();
  assert.equal(await selection(), "Row-162");
  assert.ok(Math.abs((await rewritten.boundingBox()).y - top) < 3, "Full replacement lost its position");

  console.log("Checking the live draft against an offline agent editing the same path");
  await press("Control+a");
  await page.keyboard.insertText("本地草稿\n第二行");
  await dirty.waitFor();
  // The mock agent uses exclusive creation. Simulate an editor replacing the
  // file and check that the draft survives the missing-file interval too.
  unlinkSync(file);
  await banner.getByText(/删除或移动/).waitFor();
  await chat.click();
  await page.getByRole("tab", { name: path }).click();
  await editor.getByText("本地草稿").waitFor();
  await run({ type: "session.send", sessionId: session.id, prompt: "[MOCK_EDIT:shared.md] 写入测试文件" });
  await button("对照差异", banner).click();
  await modal.getByLabel("磁盘版本").filter({ hasText: "mockUpdatedAt" }).waitFor();
  await modal.getByLabel("本地编辑").filter({ hasText: "本地草稿" }).waitFor();
  await press("Escape");
  await modal.waitFor(hidden);
  await banner.waitFor();
  await button("保存文件 (Ctrl+S)").click();
  await modal.waitFor();
  assert.match(read(), /mockUpdatedAt/);
  write("磁盘再次修改\n第二行");
  await modal.getByText(/磁盘文件再次更改/).waitFor();
  await modal.getByLabel("磁盘版本").filter({ hasText: "磁盘再次修改" }).waitFor();
  await button("保留本地编辑", modal).click();
  await modal.waitFor(hidden);
  await banner.waitFor(hidden);
  await dirty.waitFor();
  assert.equal(read(), "磁盘再次修改\r\n第二行");

  console.log("Checking another intervening write, keep, save and CRLF");
  write("保存前又有变化\n第二行");
  await editor.focus();
  await press("Control+s");
  await modal.waitFor();
  assert.equal(read(), "保存前又有变化\r\n第二行");
  await button("保留本地编辑", modal).click();
  await modal.waitFor(hidden);
  await press("Control+s");
  await dirty.waitFor(hidden);
  assert.equal(read(), "本地草稿\r\n第二行");

  console.log("Checking reload confirmation, comparison and clean Markdown preview");
  await editor.focus();
  await press("Control+End");
  await page.keyboard.insertText("未保存");
  write("# 新版\n第二行");
  await button("从磁盘重载", banner).click();
  await button("取消").click();
  await editor.getByText(/未保存/).waitFor();
  await button("对照差异", banner).click();
  await button("放弃编辑并重载", modal).click();
  await modal.waitFor(hidden);
  await dirty.waitFor(hidden);
  await editor.getByText(/新版/).waitFor();
  await button("预览 Markdown (Ctrl+Shift+V)").click();
  write("# 再次更新");
  await page.locator(".markdown-preview h1").filter({ hasText: "再次更新" }).waitFor();
  assert.equal(await dirty.count(), 0);

  console.log("Checking separate changes and disk reload from the banner");
  await button("返回编辑 (Ctrl+Shift+V)").click();
  await editor.focus();
  await press("Control+a");
  const middle = lines.slice(0, 40).join("\n");
  await page.keyboard.insertText("开头\n" + middle + "\n结尾");
  write("开始\n" + middle + "\n结束");
  await button("对照差异", banner).click();
  await button("下一处差异", modal).click();
  await modal.getByText("2 / 2").waitFor();
  await modal.locator(".cm-activeLine.cm-changedLine").filter({ hasText: "结尾" }).waitFor();
  await settle();
  const png = await app.evaluate(async ({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const capture = await contents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    return capture.toPNG().toString("base64");
  });
  writeFileSync(join(output, "editor-comparison.png"), Buffer.from(png, "base64"));
  await button("上一处差异", modal).click();
  await modal.getByText("1 / 2").waitFor();
  await modal.locator(".cm-activeLine.cm-changedLine").filter({ hasText: "开头" }).waitFor();
  await press("Escape");
  await button("从磁盘重载", banner).click();
  await button("重新加载").click();
  await dirty.waitFor(hidden);
  await editor.getByText("开始", { exact: true }).waitFor();
  assert.equal(await banner.count(), 0);

  console.log("Checking keep and keyboard save directly from the banner");
  await editor.focus();
  await press("Control+a");
  await page.keyboard.insertText("保留这份编辑");
  write("新的磁盘内容");
  await button("保留本地编辑", banner).click();
  await banner.waitFor(hidden);
  assert.equal(read(), "新的磁盘内容");
  await press("Control+s");
  await dirty.waitFor(hidden);
  assert.equal(read(), "保留这份编辑");
  await checkEditorHistory({ page, project, worktreeId: mainWorktree.id, chat, editor, banner, modal, button, press });
  assert.deepEqual(errors, []);
  console.log("Flow external file checks passed");
} finally {
  await app?.close().catch(() => {});
  await server.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
