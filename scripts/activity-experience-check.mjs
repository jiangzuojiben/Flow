// After the desktop and server builds: node scripts/activity-experience-check.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { bindTestPort } from "./test-port.mjs";

mkdirSync("output", { recursive: true });
const home = mkdtempSync(resolve("output/flow-activity-check-"));
Object.assign(process.env, {
  TMP: home, TEMP: home, TMPDIR: home, HOME: home, USERPROFILE: home, APPDATA: home,
  LOCALAPPDATA: home, XDG_CONFIG_HOME: home, CODEX_HOME: home, GIT_CEILING_DIRECTORIES: home,
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  FLOW_ALLOW_MULTI_INSTANCE: "1", FLOW_E2E: "1",
});
for (const key of ["ELECTRON_RUN_AS_NODE", "FLOW_RENDERER_URL", "FLOW_SMOKE_TEST", "FLOW_TEST_ONBOARDING", "FLOW_TEST_SPLASH"])
  delete process.env[key];
const { createFlowServer } = await import("../apps/server/dist/server.js");
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(home, "runtime") });
let app;
try {
  const { settings } = server.sessions.adapters;
  let approvals = [];
  server.store.setAgentStateProvider(() => ({
    installedAgents: settings.agents, agentSettings: settings.settings, agentApprovals: approvals,
  }));
  const command = server.executeCommand;
  await command({ type: "agents.update", change: { kind: "defaults", patch: { preferred: "mock", surface: "chat" } } });
  const project = async name => {
    const repoPath = join(home, name);
    mkdirSync(repoPath);
    return command({ type: "project.import", name, repoPath });
  };
  const a = await project("Alpha");
  const b = await project("Beta");
  const chat = async wt => (await command({ type: "session.create", title: "检查", worktreeId: wt.id,
    surface: "chat", providerId: "mock", policy: "plan_readonly" })).session;
  const first = await chat(a.mainWorktree);
  const second = await chat(b.mainWorktree);
  app = await electron.launch({ executablePath: electronPath,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(home, "profile")],
    env: { ...process.env, FLOW_SERVER_URL: "http://127.0.0.1:" + server.port }, timeout: 20000 });
  const page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await app.evaluate(({ ipcMain }) => {
    globalThis.alerts = [];
    ipcMain.removeHandler("flow:notify");
    ipcMain.handle("flow:notify", (_, item) => { globalThis.alerts.push(item.id); return true; });
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const item = name => page.getByRole("menuitem", { name }).click();
  const tree = wt => page.locator('[data-worktree="' + wt.id + '"]');
  const menu = () => tree(a.mainWorktree).click({ button: "right" });
  const composer = page.getByLabel("聊天输入框", { exact: true });
  await button("Flow 设置").click();
  await page.getByLabel("搜索设置").fill("通知");
  await button("系统通知").click();
  for (const name of ["任务完成", "需要输入"]) await page.getByRole("switch", { name, exact: true }).click();
  await button("关闭设置").click();
  await tree(a.mainWorktree).click();
  await composer.fill("保留的草稿");
  await menu();
  await item("稍后跟进");
  await menu();
  await item("静音普通通知 1 小时");
  await tree(b.mainWorktree).click();
  await tree(a.mainWorktree).click();
  await tree(a.mainWorktree).getByLabel("稍后跟进").waitFor();
  assert.equal(await composer.inputValue(), "保留的草稿");
  await button("Alpha 的项目操作").press("Enter");
  await item("在侧栏隐藏项目");
  const c = await project("Gamma");
  await tree(c.mainWorktree).waitFor();
  await tree(b.mainWorktree).waitFor();
  assert.equal(await tree(a.mainWorktree).count(), 0);
  assert.equal(await composer.inputValue(), "保留的草稿");
  server.store.updateAgentSession(first.id, {}, "session.turn.completed");
  server.store.updateAgentSession(first.id, {}, "session.turn.failed");
  server.store.updateAgentSession(second.id, {}, "session.turn.completed");
  approvals = [{ id: "live", sessionId: first.id, title: "审批", options: [] }];
  server.store.updateAgentSession(first.id, {});
  await button("1 项待处理").waitFor();
  await page.locator(".session-center-trigger").click();
  await page.getByRole("button", { name: /^需要我/ }).click();
  const row = page.locator('[data-session="' + first.id + '"]');
  await row.locator(".session-handle").waitFor();
  assert.equal(await row.count(), 1);
  assert.deepEqual(await app.evaluate(() => globalThis.alerts), [second.id, "live"]);
  approvals = [];
  server.store.updateAgentSession(first.id, {});
  await row.getByText(/已处理或撤回/).waitFor();
  assert.equal(await row.locator(".session-handle").count(), 0);
  await row.locator(".session-open").press("Enter");
  await page.locator('.tab[aria-selected=true]').filter({ hasText: "检查" }).first().waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("flow.selected")), a.mainWorktree.id);
  await button("已隐藏项目").click();
  await item("恢复 Alpha");
  await menu();
  await item("恢复普通通知");
  await button("工作区看板").click();
  const board = page.getByRole("dialog", { name: "工作区看板" });
  await board.getByLabel("看板项目").selectOption(a.project.id);
  await board.getByRole("button", { name: "稍后跟进", exact: true }).click();
  await board.getByLabel("恢复上次筛选").check();
  await board.getByLabel("搜索看板").fill("临时关键词");
  await board.getByLabel("关闭", { exact: true }).click();
  assert.equal(await page.evaluate(() => localStorage.getItem("flow.workbench.v1").includes("临时关键词")), false);
  await page.reload();
  await tree(a.mainWorktree).waitFor();
  await button("工作区看板").click();
  await board.getByText("状态 · 稍后跟进").waitFor();
  assert.equal(await board.getByLabel("搜索看板").inputValue(), "");
  assert.equal(await board.getByLabel("看板项目").inputValue(), a.project.id);
  await board.getByRole("button", { name: "清除筛选" }).click();
  assert.equal(await board.locator(".wb-card").count(), 3);
  await page.keyboard.press("Escape");
  await menu();
  await item("取消稍后跟进");
  assert.deepEqual(errors, []);
  console.log("Activity and board checks passed");
} finally {
  await app?.close();
  await server.close();
}
