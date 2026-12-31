// Cross-feature regression for the two-project field study. Run after npm run build.
import assert from "node:assert/strict";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

await withDesktopHarness({ failureName: "resume-tasks-failure" }, async ctx => {
  const { app, page, server, notes, snapshot, press, search, composer, button, resize, until, count } = ctx;
  const shot = async name => {
    // Wake the hidden compositor before capturing the verified state.
    await app.evaluate(async ({ BrowserWindow }) => {
      const { webContents } = BrowserWindow.getAllWindows()[0];
      await webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    });
    await ctx.shot("resume-tasks-" + name);
  };
  const command = server.executeCommand;
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("flow:hostname");
    ipcMain.handle("flow:hostname", () => "Flow Lab");
  });
  await resize(1280, 800);
  await command({ type: "agents.update", change: { kind: "defaults", patch: { preferred: "mock", surface: "chat" } } });
  const draft = "原始草稿，待确认后继续";
  const task = page.getByRole("textbox", { name: "任务草稿" });
  await task.fill(draft);
  await shot("welcome");
  await button("输入路径").click();
  await page.getByPlaceholder("输入绝对路径").waitFor();
  await press("Escape");
  assert.equal(await task.inputValue(), draft);
  await button("输入路径").click();
  await page.getByPlaceholder("输入绝对路径").fill(ctx.project);
  await button("添加项目", ctx.dialog).click();
  const review = page.getByRole("dialog", { name: "先写任务" });
  await review.waitFor();
  assert.match(await review.innerText(), /分支 main/);
  assert.equal(await task.inputValue(), draft);
  assert.equal(snapshot().agentSessions.length, 0);
  await shot("confirm");
  await button("创建聊天草稿", review).click();
  await review.waitFor({ state: "hidden" });
  await until(async () => await composer.isVisible() && await composer.inputValue() === draft, "Unbound draft lost");
  const main = snapshot().worktrees[0];
  const create = async (worktreeId, title) => (await command({
    type: "session.create", providerId: "mock", surface: "chat", policy: "plan_readonly", title, worktreeId,
  })).session;
  for (const title of ["复核队列顺序", "检查重试次数", "比对空队列", "核对缓存", "复现重复提交",
    "设计交互", "修复样式", "检查文案", "准备发布"]) await create(main.id, title);
  const docs = await command({ type: "project.import", name: "Docs", repoPath: notes });
  const release = await create(docs.mainWorktree.id, "发布说明");
  server.store.insertDecisionGate({
    id: "docs-scope", projectId: docs.project.id, sourceType: "session", sourceId: release.id, status: "needs_you",
    title: "确认文档更新范围", question: "是否纳入本次发布？", options: [{ id: "yes", label: "纳入" }],
    createdAt: new Date().toISOString(),
  });
  const center = page.getByRole("dialog", { name: "会话中心" });
  const scope = center.getByLabel("按项目筛选会话");
  const rows = center.locator(".session-item");
  await button("会话中心").click();
  await count(rows, 11);
  await center.locator('[data-session="' + release.id + '"]').getByText("待决策", { exact: true }).waitFor();
  await press("Escape");
  await page.getByRole("button", { name: /^展开 main 的会话/ }).click();
  const list = page.getByRole("list", { name: "main 的会话和草稿" });
  await count(list.getByRole("button"), 10);
  await list.getByRole("button", { name: /复核队列顺序/ }).click();
  await page.getByRole("tab", { name: "复核队列顺序", selected: true }).waitFor();
  await list.getByRole("button", { name: /^打开草稿/ }).click();
  await until(async () => await composer.inputValue() === draft, "Sidebar failed to reopen draft");
  await shot("sidebar");
  const divider = page.getByRole("separator", { name: "调整侧边栏宽度" });
  for (let i = 0; i < 9; i++) await divider.press("ArrowLeft");
  await until(async () => (await page.locator(".left").first().boundingBox())?.width === 244, "Sidebar minimum width");
  const toggle = page.getByRole("button", { name: /^收起 main 的会话/ });
  assert.ok(await toggle.evaluate(el => {
    const card = el.closest(".wt-entry");
    return card.scrollWidth <= card.clientWidth + 1 &&
      [...card.querySelectorAll(".wt-session-name")].every(name => name.clientWidth > 40);
  }), "Narrow sidebar must leave room for titles and statuses");
  await toggle.press("ArrowRight");
  await list.locator("button:focus").waitFor();
  await press("End");
  await press("ArrowLeft");
  await list.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: /^展开 main 的会话/ }).focus();
  await press("Enter");
  await count(list.getByRole("button"), 10);
  await divider.press("Home");
  await press("Control+k");
  const recent = page.getByRole("group", { name: "最近访问" }).getByRole("option");
  await recent.first().waitFor();
  assert.match(await recent.first().innerText(), /复核队列顺序/);
  await count(page.getByRole("option").filter({ hasText: "复核队列顺序" }), 1);
  await page.getByRole("option", { name: /发布说明.*待决策/ }).waitFor();
  await shot("recent");
  await press("Escape");

  const fromSearch = async (range, query, expectedScope, expectedCount) => {
    await press("Control+k");
    await search.press("F6");
    await page.getByRole("menuitem", { name: range, exact: true }).click();
    await search.fill(query);
    await search.press("Enter");
    await center.waitFor();
    assert.equal(await scope.inputValue(), expectedScope, "Scope lost for " + range + " / " + query);
    await count(rows, expectedCount);
  };
  await fromSearch("Docs", "待处理", docs.project.id, 1);
  assert.equal(await rows.first().getAttribute("data-session"), release.id);
  await shot("docs");
  await press("Escape");
  await fromSearch("Flow", "待处理", main.projectId, 0);
  assert.equal(await button("结果标为已读", center).count(), 0);
  await press("Escape");
  await fromSearch("Docs", "异常", docs.project.id, 0);
  assert.equal(await center.getByRole("button", { name: /^异常/ }).getAttribute("aria-pressed"), "true");
  await press("Escape");
  await fromSearch("Docs", "待决策", docs.project.id, 1);
  assert.equal(await center.getByLabel("按请求类型筛选").inputValue(), "待决策");
  await button("在当前范围搜历史", center).click();
  await search.waitFor();
  await press("Escape");
  await count(rows, 1);
  assert.equal(await scope.inputValue(), docs.project.id);
  assert.equal(await center.getByLabel("按请求类型筛选").inputValue(), "待决策");
  await press("Escape");
  await fromSearch("Flow / main", "草稿", "wt:" + main.id, 1);
  await rows.locator(".session-open").click();
  await center.waitFor({ state: "hidden" });
  assert.equal(await composer.inputValue(), draft);
  console.log("Project, worktree, decision, empty state, history return and draft scopes passed");

  await press("Control+p");
  await search.fill("queue.ts:4");
  await page.locator("#search-list [role=option]").filter({ hasText: "queue.ts" }).first().waitFor();
  await search.press("Enter");
  const file = page.getByRole("tab", { name: "queue.ts", selected: true });
  await file.waitFor();
  assert.match(await file.getAttribute("title"), /最近标签.*Ctrl\+Tab/);
  await press("Control+Tab");
  await until(async () => await composer.isVisible() && await composer.inputValue() === draft, "Missing original draft");
  assert.equal(snapshot().decisionGates.find(g => g.id === "docs-scope").status, "needs_you");
  assert.equal(snapshot().agentSessions.length, 10);
  assert.ok(snapshot().agentSessions.every(s => !server.store.listSessionMessages(s.id).length));
  console.log("Same-pane switch preserved the unsent draft. No message sent or decision submitted.");
});
