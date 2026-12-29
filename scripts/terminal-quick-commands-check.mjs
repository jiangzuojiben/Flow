// Run after npm run build. Use real renderer, WebSocket and PTYs, with an
// offline input recorder instead of a shell. No test text is ever evaluated.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

const dir = mkdtempSync(join(tmpdir(), "flow-commands-"));
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(dir, "runtime") });
const create = server.ptys.createSession.bind(server.ptys);
const recorder = [
  "process.stdin.setRawMode(true);",
  "process.stdin.on('data', chunk => process.stdout.write(chunk.toString('hex')));",
  "console.log('READY');",
].join("\n");
server.ptys.createSession = params => create({
  ...params, executable: { file: process.execPath, args: ["-e", recorder], env: process.env },
});
const createAgent = server.sessions.createSession.bind(server.sessions);
server.sessions.createSession = params => {
  assert.equal(params.providerId, "mock");
  return createAgent(params);
};
const writes = [];
const write = server.ptys.write.bind(server.ptys);
server.ptys.write = (id, data) => {
  // ConPTY requests device attributes and focus notifications from xterm.
  if (!["\x1b[?1;2c", "\x1b[I", "\x1b[O"].includes(data)) writes.push([id, data]);
  write(id, data);
};
const terminals = () => server.ptys.listSessions();
const add = async name => {
  const repoPath = join(dir, name);
  mkdirSync(repoPath);
  return (await server.executeCommand({ type: "project.import", repoPath })).mainWorktree;
};
async function received(id, text) {
  const hex = Buffer.from(text).toString("hex");
  for (let i = 0; i < 150; i++) {
    if (server.ptys.getScrollback(id).includes(hex)) return;
    await pause(50);
  }
  assert.fail("The expected terminal did not receive the input");
}

let app, page, dialog;
const errors = [];
async function launch() {
  const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, env, timeout: 20000,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(dir, "profile"),
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(8500);
  page.on("pageerror", e => errors.push(e.message));
  dialog = page.getByRole("dialog");
}
try {
  const one = await add("Alpha");
  const two = await add("Beta");
  await launch();
  const button = (name, root = page) => root.getByRole("button", { name, exact: true });
  const select = wt => page.locator('[data-worktree="' + wt.id + '"]').click();
  const open = async (root = page) => {
    await button("终端快捷命令", root).click();
    await dialog.getByText(/目标终端/).waitFor();
  };
  const press = key => page.keyboard.press(key);
  const name = () => dialog.getByLabel("名称", { exact: true });
  const text = dialog.getByRole("textbox", { name: "命令", exact: true });
  const scope = dialog.getByRole("combobox");
  const enter = dialog.getByRole("checkbox", { name: /追加回车/ });
  await select(one);
  console.log("Checking scope, paste validation and default insertion");
  await press("Control+t");
  await open();
  const first = terminals()[0].id;
  assert.ok((await dialog.innerText()).includes(first.slice(0, 8)));
  await button("新建快捷命令").click();
  assert.equal(await scope.inputValue(), "project");
  assert.equal(await enter.isChecked(), false);
  await name().fill("本地构建");
  for (const bad of ["build\r\ntest", "build\n", "build\x1b[1~"]) {
    await text.fill(bad);
    assert.ok(await button("保存").isDisabled());
  }
  await text.fill("npm run build");
  await button("保存").click();
  await button("新建快捷命令").click();
  await name().fill("全部测试");
  await text.fill("npm test");
  await scope.selectOption("global");
  await enter.check();
  await button("保存").click();
  await button("填入并回车").waitFor();
  assert.deepEqual(writes, []);
  await button("仅填入").dblclick();
  await received(first, "npm run build");
  assert.deepEqual(writes, [[first, "npm run build"]]);

  // Restart Electron with the same private profile and a still-running PTY.
  await app.close();
  await launch();
  console.log("Checking persistence and project switching");
  await open();
  await button("编辑 本地构建").click();
  await name().fill("重新构建");
  await button("保存").click();
  await button("编辑 重新构建").waitFor();
  await press("Escape");
  await select(two);
  await press("Control+t");
  await open();
  assert.equal(await dialog.getByText("重新构建").count(), 0);
  await button("填入并回车").dblclick();
  const other = terminals().find(t => t.worktreeId === two.id).id;
  await received(other, "npm test");
  assert.deepEqual(writes.splice(0), [[first, "npm run build"], [other, "npm test\r"]]);

  await select(one);
  console.log("Checking split panes, reconnect and target closure");
  // Capture only this test window's transport so we can disconnect mid-dialog.
  await page.evaluate(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      window.testSocket = this;
      send.call(this, data);
    };
  });
  await button("向右拆分").click();
  const left = page.getByLabel("窗格 1", { exact: true });
  const right = page.getByLabel("窗格 2", { exact: true });
  await open(right);
  const second = terminals().find(t => t.worktreeId === one.id && t.id !== first).id;
  assert.ok((await dialog.innerText()).includes(second.slice(0, 8)));
  await button("仅填入").focus();
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  assert.ok(await dialog.isVisible());
  await page.keyboard.up("Enter");
  await received(second, "npm run build");
  await open(left);
  await page.evaluate(() => window.testSocket.close());
  await dialog.waitFor({ state: "hidden" });
  await open(left);
  assert.deepEqual(writes.splice(0), [[second, "npm run build"]]);
  await button("仅填入").click();
  await open(right);
  await server.executeCommand({ type: "terminal.close", terminalId: second });
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(writes.splice(0), [[first, "npm run build"]]);

  await press("Control+Alt+a");
  console.log("Checking floating terminal and removal");
  const floating = page.getByRole("complementary", { name: "浮动终端" });
  await open(floating);
  const panel = terminals().find(t => t.worktreeId === one.id && t.id !== first).id;
  assert.ok((await dialog.innerText()).includes(panel.slice(0, 8)));
  await button("填入并回车").click();
  await received(panel, "npm test");
  await open(floating);
  await button("编辑 全部测试").click();
  await dialog.getByRole("combobox").selectOption("project");
  await button("删除").click();
  await dialog.getByText(/确定删除全局快捷命令/).waitFor();
  await button("确认删除").click();
  await button("新建快捷命令").waitFor();
  assert.equal(await dialog.getByText("全部测试").count(), 0);
  await page.evaluate(() => localStorage.removeItem("flow.terminal-commands.v1"));
  await button("仅填入").click();
  await dialog.getByRole("alert").filter({ hasText: "已更改" }).waitFor();
  await press("Escape");
  await press("Control+Alt+a");
  await floating.waitFor({ state: "hidden" });

  console.log("Checking agent CLI isolation");
  await select(two);
  await server.executeCommand({
    type: "session.create", worktreeId: two.id, providerId: "mock", title: "离线 CLI", surface: "cli",
  });
  await page.getByRole("tab", { name: "离线 CLI", exact: true }).click();
  await page.locator(".terminal-pane .back-chat.surface-switch").waitFor();
  await page.locator(".terminal-pane .xterm-helper-textarea").waitFor({ state: "attached" });
  assert.equal(await button("终端快捷命令").count(), 0);
  assert.deepEqual(writes, [[panel, "npm test\r"]]);
  assert.deepEqual(errors, []);
  console.log("Terminal quick command checks passed");
} finally {
  await app?.close().catch(() => {});
  await server.close();
  rmSync(dir, { force: true, recursive: true, maxRetries: 8, retryDelay: 180 });
}
