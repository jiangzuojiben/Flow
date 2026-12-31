// Run after npm run build. Only temporary repositories, a private Electron profile and Flow Mock are used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

const root = mkdtempSync(join(tmpdir(), "flow-sidebar-check-"));
process.env.CODEX_HOME = join(root, "codex");
process.env.GIT_CEILING_DIRECTORIES = root;
process.env.GIT_CONFIG_GLOBAL = join(root, "gitconfig");
let app, server;
try {
  const reservation = createServer();
  const port = await bindTestPort(reservation);
  await new Promise(resolve => reservation.close(resolve));
  server = await createFlowServer({ port, dataDir: join(root, "runtime") });
  const createSession = server.sessions.createSession.bind(server.sessions);
  server.sessions.createSession = request => {
    assert.equal(request.providerId, "mock", "Workspace checks must use Flow Mock");
    return createSession(request);
  };
  const command = server.executeCommand;
  await command({ type: "agents.update", change: { kind: "defaults", patch: { preferred: "mock" } } });
  const add = async (name, branch) => {
    const repoPath = join(root, name);
    mkdirSync(repoPath);
    if (branch) {
      const git = (...args) => execFileSync("git", args, { cwd: repoPath, windowsHide: true, stdio: "pipe" });
      git("init", "-b", branch);
      writeFileSync(join(repoPath, "index.ts"), "export const example = 1;\n");
      git("add", "index.ts");
      git("-c", "user.name=Flow Test", "-c", "user.email=test@flow.local", "-c", "commit.gpgSign=false",
        "commit", "-m", "Initial commit");
    }
    return command({ type: "project.import", name, repoPath });
  };
  const a = await add("Alpha", "main");
  const b = await add("Beta", "trunk");
  const notes = await add("项目笔记");
  const { worktree: first } = await command({ type: "worktree.create", projectId: a.project.id, name: "编辑器" });
  const { worktree: second } = await command({ type: "worktree.create", projectId: b.project.id, name: "导航" });

  const env = { ...process.env, FLOW_SERVER_URL: "http://127.0.0.1:" + port, FLOW_E2E: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, env, timeout: 20000,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile"),
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
  });
  const page = await app.firstWindow();
  const wakeWindow = () => app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.webContents.setBackgroundThrottling(false);
    await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
  });
  await wakeWindow();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const button = name => page.getByRole("button", { name, exact: true });
  const press = key => page.keyboard.press(key);
  const choose = async (menu, role, ...labels) => {
    await button(menu).click();
    for (const name of labels) await page.getByRole(role, { name, exact: true }).click();
    await press("Escape");
  };
  const order = (...worktrees) => page.waitForFunction(ids => {
    const rows = [...document.querySelectorAll(".project-list .wt-top")];
    return rows.length === ids.length && rows.every((row, i) => row.dataset.worktree === ids[i]);
  }, worktrees.map(w => w.id), { polling: 50 });
  const selected = id => page.locator('.wt-top[aria-current=page][data-worktree="' + id + '"]').waitFor();

  await order(a.mainWorktree, first, b.mainWorktree, second, notes.mainWorktree);
  const alpha = page.locator(".project-title").filter({ hasText: "Alpha" });
  await alpha.click();
  await button("筛选工作区").click();
  await page.getByRole("textbox", { name: "搜索项目" }).fill("bEtA");
  await press("Enter");
  await order(b.mainWorktree, second);
  await page.getByRole("menuitemcheckbox", { name: "隐藏默认分支" }).click();
  await press("Escape");
  await order(second);
  await button("清除筛选").click();
  await selected(a.mainWorktree.id);
  await page.locator(".wt-top[aria-current=page]:focus").waitFor();

  // The removal guard must include dirty workspaces hidden by a filter.
  await press("Control+p");
  await page.getByLabel("搜索内容", { exact: true }).fill("index.ts");
  await page.getByRole("option").filter({ hasText: "index.ts" }).first().click();
  await page.locator(".cm-content").click();
  await page.keyboard.insertText("unsaved");
  await page.locator(".modified").waitFor();
  await choose("筛选工作区", "menuitemcheckbox", "隐藏默认分支");
  await order(first, second, notes.mainWorktree);
  await alpha.click({ button: "right" });
  await page.getByRole("menuitem", { name: "从 Flow 移除" }).click();
  await button("移除项目").click();
  await page.getByRole("alert").filter({ hasText: "请先保存或关闭未保存的文件" }).waitFor();
  assert.equal(server.store.getSnapshot().projects.length, 3);
  await button("取消").click();
  await press("Control+w");
  await button("放弃更改").click();

  await choose("筛选工作区", "menuitemcheckbox", "Alpha", "Beta");
  await order(first, second);
  await press("Control+2");
  await selected(second.id);
  await choose("分组和排序", "menuitemradio", "不分组", "最近活动");
  await order(second, first);
  await press("Control+Shift+ArrowDown");
  await selected(first.id);
  await press("Control+Shift+ArrowUp");
  await selected(second.id);
  await command({ type: "worktree.update", worktreeId: first.id, comment: "刚刚更新" });
  await order(first, second);

  const { session } = await command({ type: "session.create", worktreeId: first.id,
    providerId: "mock", policy: "plan_readonly", title: "离线检查" });
  server.store.insertDecisionGate({
    id: "sidebar-gate", projectId: a.project.id, sourceType: "session", sourceId: session.id, status: "needs_you",
    title: "确认操作", question: "继续？", options: [{ id: "yes", label: "继续" }], createdAt: new Date().toISOString(),
  });
  await command({ type: "session.send", sessionId: session.id, prompt: "检查列表" });
  await page.locator(".wt-top .message-dot").waitFor();
  await choose("分组和排序", "menuitemradio", "按状态分组");
  await choose("筛选工作区", "menuitemradio", "仅看未读");
  await order(first);
  await choose("筛选工作区", "menuitemradio", "仅看待回应");
  await order(first);
  await choose("筛选工作区", "menuitemradio", "仅看待审批");
  await order();
  await choose("筛选工作区", "menuitemradio", "仅看待决策");
  await order(first);
  await choose("筛选工作区", "menuitemcheckbox", "Alpha");
  await page.getByText("没有匹配的工作区").waitFor();
  await order();
  await press("Control+Shift+0");
  await selected(second.id);
  await page.locator(".wt-top[aria-current=page]:focus").waitFor();

  for (let i = 0; i < 5; i++) await add("资料-" + i);
  await page.waitForFunction(() => document.querySelectorAll(".wt-top").length === 10, undefined, { polling: 50 });
  // Reading the unread conversation can move its row. Compare each key with the current ordering.
  for (let i = 1; i <= 9; i++) {
    const id = await page.locator(".project-list .wt-top").nth(i - 1).getAttribute("data-worktree");
    await press("Control+" + i);
    await selected(id);
  }
  await choose("分组和排序", "menuitemradio", "不分组");
  await choose("筛选工作区", "menuitemcheckbox", "隐藏默认分支", "Alpha", "Beta");
  await order(first, second);
  await command({ type: "worktree.update", worktreeId: second.id, comment: "更新排序" });
  await order(second, first);
  await press("Control+1");
  await selected(second.id);
  await page.reload();
  await wakeWindow();
  await order(second, first);
  await selected(second.id);
  assert.equal(await page.locator(".project-title").count(), 0);

  // Clicking comment, name or non-action branch text selects the workspace; double-clicking name/comment edits it.
  const firstCard = page.locator("#wt-" + first.id);
  const secondCard = page.locator("#wt-" + second.id);
  const editDialog = page.locator('dialog[open][aria-label="编辑工作区"]');

  await firstCard.locator(".wt-comment").click();
  await selected(first.id);
  assert.equal(await editDialog.count(), 0, "Single-clicking .wt-comment must not open editWorktree dialog");

  await secondCard.locator(".wt-branch").click();
  await selected(second.id);
  assert.equal(await editDialog.count(), 0, "Single-clicking branch text must not open editWorktree dialog");

  await firstCard.locator(".wt-top").click();
  await selected(first.id);
  assert.equal(await editDialog.count(), 0, "Single-clicking .wt-top must not open editWorktree dialog");

  await secondCard.locator(".wt-comment").dblclick();
  await editDialog.waitFor();
  await selected(second.id);
  await button("取消").click();
  await editDialog.waitFor({ state: "hidden" });

  await firstCard.locator(".wt-top").dblclick();
  await editDialog.waitFor();
  await selected(first.id);
  await button("取消").click();
  await editDialog.waitFor({ state: "hidden" });

  await firstCard.locator(".wt-top").focus();
  await press("F2");
  await editDialog.waitFor();
  await button("取消").click();
  await editDialog.waitFor({ state: "hidden" });

  await secondCard.hover();
  await secondCard.locator(".row-menu").click();
  await page.getByRole("menuitem", { name: "编辑名称和备注" }).waitFor();
  await selected(first.id);
  assert.equal(await editDialog.count(), 0, "Opening row menu must not open editWorktree dialog");
  await page.getByRole("menuitem", { name: "编辑名称和备注" }).click();
  await editDialog.waitFor();
  await button("取消").click();
  await editDialog.waitFor({ state: "hidden" });

  await secondCard.click({ button: "right" });
  await page.getByRole("menuitem", { name: "编辑名称和备注" }).click();
  await editDialog.waitFor();
  await button("取消").click();
  await editDialog.waitFor({ state: "hidden" });

  await firstCard.locator(".tiny-agent").first().dblclick();
  assert.equal(await editDialog.count(), 0, "Double-clicking .tiny-agent must not open editWorktree dialog");

  await secondCard.hover();
  await secondCard.locator(".quick-chat").click();
  await selected(second.id);
  assert.equal(await editDialog.count(), 0, "Clicking .quick-chat must not open editWorktree dialog");

  assert.deepEqual(errors, []);
  console.log("Workspace filters, grouping, activity order, reveal, card interactions and number keys passed");
} finally {
  await app?.close().catch(() => {});
  await server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 });
}
