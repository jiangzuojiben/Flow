// Run after npm run build. Local test project, isolated profile, Flow Mock only.
import assert from "node:assert/strict";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

await withDesktopHarness({ failureName: "sessions-failure" }, async ctx => {
  const { app, page, project, notes, server, press, button, resize, shot, count, composer, until, snapshot } = ctx;
  const command = server.executeCommand;
  const center = page.getByRole("dialog", { name: "会话中心" });
  const handoff = page.getByRole("dialog", { name: "交接给智能体" });
  const row = s => center.locator('[data-session="' + s.id + '"]');
  const enter = async s => {
    if (!await center.isVisible()) await button("会话中心").click();
    await row(s).locator(".session-open").click();
    await center.waitFor({ state: "hidden" });
  };
  const filter = name => center.getByRole("group", { name: "按状态筛选会话" }).getByRole("button", { name: new RegExp("^" + name) });
  const search = center.getByRole("textbox", { name: "搜索会话" });
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("flow:hostname");
    ipcMain.handle("flow:hostname", () => "Flow Test");
  });
  await command({ type: "agents.update", change: { kind: "defaults", patch: { preferred: "mock", surface: "chat" } } });
  const a = await command({ type: "project.import", name: "Flow", repoPath: project });
  const b = await command({ type: "project.import", name: "文档", repoPath: notes });
  const create = async (title, wt = a.mainWorktree) => (await command({
    type: "session.create", worktreeId: wt.id, title, surface: "chat", providerId: "mock", policy: "plan_readonly",
  })).session;
  const original = await create("梳理会话切换逻辑");
  const target = await create("复核草稿恢复");
  const other = await create("整理使用说明", b.mainWorktree);
  const { room } = await command({
    type: "team.room.create", name: "方案评审组", topic: "切换、回退与跨会话交接", worktreeId: a.mainWorktree.id,
    projectId: a.project.id, moderatorBotId: "bot-coordinator", memberBotIds: ["bot-reviewer", "bot-qa"],
    deliverableKind: "report", maxRounds: 2,
  });
  await resize(1280, 780);
  await command({ type: "session.send", sessionId: original.id, prompt: "请检查同步时机，再请 @qa 验证。" });
  await until(() => server.store.getAgentSession(original.id)?.status === "idle" &&
    server.store.listSessionMessages(original.id).length === 2, "Mock conversation did not finish");
  await enter(target);
  await composer.fill("已有复核要点");
  await page.getByLabel("选择附件").setInputFiles({ name: "checklist.txt", mimeType: "text/plain", buffer: Buffer.from("verify") });
  await page.getByText("checklist.txt", { exact: true }).first().waitFor();
  await button("会话中心").click();
  await button("复核草稿恢复 的会话操作", center).click();
  await center.getByRole("menuitem", { name: "关闭标签页" }).click();
  await button("仅关闭标签页").click();
  await center.waitFor({ state: "hidden" });
  await button("会话中心").click();
  await row(target).getByText("未打开").waitFor();
  await filter("有草稿").click();
  await count(center.locator(".session-item"), 1);
  await search.fill("复核");
  await button(target.title + " 的会话操作", center).click();
  await center.getByRole("menuitem", { name: "查看聊天记录" }).click();
  const preview = page.getByRole("dialog", { name: "聊天记录 · " + target.title });
  await preview.getByText("暂无聊天记录").waitFor();
  await press("Escape");
  await preview.waitFor({ state: "hidden" });
  await until(() => row(target).locator(".session-open").evaluate(el => el === document.activeElement),
    "Closing history did not restore focus to the same result");
  assert.equal(await search.inputValue(), "复核");
  assert.equal(await filter("有草稿").getAttribute("aria-pressed"), "true");
  await row(target).getByText("未打开").waitFor();
  await search.clear();
  await filter("全部").click();
  await center.getByLabel("按会话类型筛选").selectOption("room");
  await count(center.locator(".session-item"), 1);
  await row(room).waitFor();
  await center.getByLabel("按会话类型筛选").selectOption("");
  await center.getByLabel("按项目筛选会话").selectOption(b.project.id);
  await count(center.locator(".session-item"), 1);
  await enter(other);
  await composer.fill("文档草稿");
  await button("会话中心").click();
  await search.fill("切换");
  await button("搜索全部历史消息", center).click();
  assert.equal(await page.getByLabel("搜索内容", { exact: true }).inputValue(), "切换");
  await press("Escape");
  assert.equal(await search.inputValue(), "切换");
  await search.fill("Flow @qa");
  await count(center.locator(".session-item"), 1);
  // A split across worktrees is impossible. Alt+Enter must not navigate instead.
  await press("Alt+Enter");
  assert.ok(await center.isVisible());
  await press("ArrowDown");
  assert.ok(await row(original).locator(".session-open").evaluate(el => el === document.activeElement));
  await press("Alt+Enter");
  assert.ok(await center.isVisible());
  await press("Enter");
  await center.waitFor({ state: "hidden" });
  const reply = page.locator(".from-agent").last();
  await reply.waitFor();
  await composer.fill("未发送的原始草稿");
  await page.locator(".from-user .message-body").first().evaluate(el => {
    const range = document.createRange();
    range.setStart(el.firstChild, 1);
    range.setEnd(el.firstChild, 5);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await button("交接选段").click();
  const excerpt = await handoff.getByLabel("交接内容").inputValue();
  assert.ok(excerpt.endsWith("> 检查同步") && !excerpt.includes("@qa"));
  await button("取消", handoff).click();
  assert.equal(await composer.inputValue(), "未发送的原始草稿");
  const handOver = async () => {
    await reply.hover();
    await button("交接给智能体", reply).click();
    await handoff.waitFor();
    await count(handoff.getByText(other.title, { exact: true }), 0);
    await count(handoff.getByText(original.title, { exact: true }), 0);
  };
  await handOver();
  await handoff.getByLabel("交接范围").selectOption("recent");
  assert.match(await handoff.getByLabel("交接内容").inputValue(), /最近 2 条消息/);
  await handoff.getByLabel("交接范围").selectOption("single");
  await handoff.getByRole("checkbox", { name: target.title }).check();
  await handoff.getByRole("checkbox", { name: room.name }).check();
  await handoff.getByLabel("补充交接要求").fill("@reviewer 请复核切换时机");
  await resize(780, 520);
  const fits = async dialog => assert.ok(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth + 1 &&
    d.scrollHeight <= d.clientHeight + 1 && d.getBoundingClientRect().bottom < innerHeight));
  await fits(handoff);
  await resize(1280, 780);
  await shot("sessions-handoff");
  await button("写入 2 份草稿", handoff).click();
  await handoff.waitFor({ state: "hidden" });
  const editor = page.locator(".pane.focused .composer :is(textarea, .cm-content)").first();
  const content = () => editor.evaluate(el => el.value ?? el.textContent);
  await until(async () => (await content()).includes("已有复核要点"), "Existing draft was overwritten");
  await page.getByText("checklist.txt", { exact: true }).first().waitFor();
  assert.equal(server.store.listSessionMessages(target.id).length, 0);
  assert.equal(server.store.listTeamRoomMessages(room.id).length, 1);
  await enter(room);
  await page.getByLabel("本次讨论安排").waitFor();
  const schedule = await page.getByLabel("本次讨论安排").textContent();
  assert.match(schedule, /Reviewer.*1 轮/i);
  assert.doesNotMatch(schedule, /QA/);
  await button("讨论模式").click();
  await page.getByRole("menuitem", { name: "只讨论一轮" }).click();
  assert.equal(snapshot().agentSessions.length, 3);
  console.log("Scoped multi-agent handoff kept the closed chat's draft and attachment, ignored quoted mentions and sent nothing");

  // The CLI keeps its own PTY and the original native session identity.
  await enter(original);
  assert.equal(await composer.inputValue(), "未发送的原始草稿");
  const switcher = button("切换至 CLI");
  assert.match(await switcher.getAttribute("title"), /原生会话 ID.*草稿/);
  await switcher.click();
  const current = () => server.store.getAgentSession(original.id);
  await until(() => current()?.surface === "cli", "Chat did not open the native CLI");
  const terminal = current().activeTerminalId;
  const scrollback = () => server.ptys.getScrollback(terminal);
  await until(() => scrollback().includes("mock-cli>"), "CLI did not become ready");
  assert.equal(current().providerSessionId, original.providerSessionId);
  assert.ok(!scrollback().includes("未发送的原始草稿"));
  await page.locator(".cli-history").getByText("有草稿").waitFor();
  server.ptys.write(terminal, "\x15check-switch" + (process.platform === "win32" ? "\r" : "\n"));
  await until(() => scrollback().includes("[Mock CLI Reply]"), "CLI turn did not complete");
  await button("查看聊天记录").click();
  const history = page.getByRole("dialog", { name: "聊天记录 · " + original.title });
  await history.getByText(/同步不会关闭终端/).waitFor();
  await button("同步本地记录", history).click();
  await history.getByText(/已同步 2 条新消息/).waitFor();
  await history.getByText(/Mock CLI Reply/).waitFor();
  await button("同步本地记录", history).click();
  await history.getByText("未发现新的本地消息").waitFor();
  assert.equal(server.store.listSessionMessages(original.id).length, 4);
  assert.equal(current().activeTerminalId, terminal);
  await button("查找", history).click();
  await history.getByPlaceholder("在聊天中查找").fill("check-switch");
  await history.getByText("1/2", { exact: true }).waitFor();
  await press("Escape");
  await history.waitFor();
  await shot("sessions-cli-history");
  await button("关闭", history).click();
  // Simulate one unreadable process snapshot without bypassing the real
  // PTY verification or close on the second attempt.
  const prepare = server.ptys.prepareChatReturn;
  let pendingProbe = true;
  server.ptys.prepareChatReturn = function (session, token) {
    if (pendingProbe && session.id === original.id && session.activeTerminalId === terminal && !token) {
      pendingProbe = false;
      return { warning: { reason: "unknown" } };
    }
    return prepare.call(this, session, token);
  };
  try {
    await button("返回聊天").click();
    const retry = page.getByRole("dialog", { name: "无法确认终端任务状态" });
    await button("保留终端并新建聊天", retry).waitFor();
    await fits(retry);
    assert.equal(current().activeTerminalId, terminal);
    assert.equal(current().surface, "cli");
    await shot("sessions-cli-retry");
    await button("重新检查并返回", retry).click();
  } finally {
    server.ptys.prepareChatReturn = prepare;
  }
  await composer.waitFor();
  assert.equal(await composer.inputValue(), "未发送的原始草稿");
  assert.equal(current().surface, "chat");
  assert.equal(current().providerSessionId, original.providerSessionId);
  assert.equal(server.store.listSessionMessages(original.id).length, 4);
  assert.equal(server.ptys.listSessions().some(t => t.id === terminal), false);
  console.log("CLI kept the native ID, did not transmit the unsent draft and synced the same transcript twice without duplicates");

  server.store.insertDecisionGate({
    id: "review-session", projectId: b.project.id, sourceType: "session", sourceId: other.id, status: "needs_you",
    title: "确认文档更新范围", question: "是否纳入本次发布？", options: [{ id: "yes", label: "纳入" }], createdAt: new Date().toISOString(),
  });
  await button("会话中心").click();
  await row(other).getByText("待决策").waitFor();
  await shot("sessions-center");
  await resize(780, 520);
  await fits(center);
  await shot("sessions-center-narrow");
  assert.ok(await row(other).evaluate(article => {
    const button = article.querySelector(".session-handle").getBoundingClientRect();
    const time = article.querySelector("time").getBoundingClientRect();
    return button.bottom <= time.top;
  }));
  await filter("待回应").click();
  await count(center.locator(".session-item"), 1);
  await center.getByLabel("按请求类型筛选").selectOption("待审批");
  await count(center.locator(".session-item"), 0);
  await center.getByLabel("按请求类型筛选").selectOption("待决策");
  await count(center.locator(".session-item"), 1);
  await center.getByText("1 个会话 · 1 项请求").waitFor();
  await row(other).getByText("待决策").click();
  const decision = page.getByRole("region", { name: "确认文档更新范围", exact: true });
  await decision.getByText("是否纳入本次发布？", { exact: true }).waitFor();
  assert.equal(server.store.getSnapshot().decisionGates.find(g => g.id === "review-session").status, "needs_you");
  await resize(1280, 780);
  await enter(original);
  await handOver();
  await handoff.getByRole("checkbox", { name: "架构师 Architect" }).check();
  await handoff.getByLabel("与来源并排打开").check();
  await button("写入草稿", handoff).click();
  await count(page.locator(".pane"), 2);
  await until(async () => (await content()).includes("[Mock CLI Reply]"), "The linked draft did not open beside its source");
  assert.equal(snapshot().agentSessions.length, 3);
  await shot("sessions-side-by-side");
  await page.reload();
  await resize(1220, 740);
  await count(page.locator(".pane"), 2);
  await until(async () => (await content()).includes("[Mock CLI Reply]"), "Draft was not restored");
  await button("会话中心").click();
  await filter("有草稿").click();
  await count(center.locator(".session-item"), 5);
  await enter(room);
  assert.equal(await button("讨论模式").innerText(), "只讨论一轮");
  const input = page.getByLabel("群聊输入框", { exact: true });
  await input.fill("请全体评审第一轮");
  await page.getByLabel("本次讨论安排").filter({ hasText: /Reviewer.*QA.*1 轮/ }).waitFor();
  await button("发送到群聊").click();
  await until(() => {
    const state = snapshot().teamRooms.find(r => r.id === room.id);
    return state.currentRound === 1 && state.status === "idle";
  }, "One round must pause before the moderator finalizes");
  const replies = () => server.store.listTeamRoomMessages(room.id).filter(m => m.senderType === "bot");
  assert.deepEqual(replies().map(m => m.senderBotId), ["bot-reviewer", "bot-qa"]);
  await input.fill("请继续检查边界情况");
  await page.getByLabel("本次讨论安排").filter({ hasText: /总结/ }).waitFor();
  await button("发送到群聊").click();
  await until(() => snapshot().teamRooms.find(r => r.id === room.id).status === "converged", "No moderator summary");
  assert.equal(replies().at(-1).senderBotId, "bot-coordinator");
  await button("群聊操作").click();
  await page.getByRole("menuitem", { name: "交接群聊总结" }).click();
  assert.match(await handoff.getByLabel("交接内容").inputValue(), /主持人总结/);
  await button("取消", handoff).click();
  await enter(other);
  await count(composer, 1);
  assert.equal(await composer.inputValue(), "文档草稿");
  await enter(original);
  await button("会话中心").click();
  await search.fill(target.title);
  await count(center.locator(".session-item"), 1);
  await press("Alt+Enter");
  await center.waitFor({ state: "hidden" });
  await count(page.locator(".pane"), 3);
  await until(async () => (await content()).includes("已有复核要点"), "Compare did not focus the other conversation");
  await button("会话中心").click();
  await button(original.title + " 的会话操作", center).click();
  await center.getByRole("menuitem", { name: /并排查看/ }).click();
  await count(page.locator(".pane"), 3);
  await until(async () => (await content()).includes("未发送的原始草稿"), "Compare overwrote the source");
  await button("会话中心").click();
  await row(target).locator(".session-open").focus();
  await press("F2");
  const rename = page.getByRole("dialog", { name: "重命名标签页" });
  await rename.getByLabel("标题").fill("继续复核");
  await button("保存", rename).click();
  await until(() => server.store.getAgentSession(target.id).title === "继续复核", "F2 did not rename the selected conversation");
  await row(target).getByText("继续复核", { exact: true }).waitFor();
  await press("Escape");
  await center.waitFor({ state: "hidden" });
  assert.match(await content(), /未发送的原始草稿/);
  assert.equal(server.store.listSessionMessages(target.id).length, 0);
  await button("工作区").click();
  const sidebar = page.locator('.wt-card:has([data-worktree="' + b.mainWorktree.id + '"])');
  await sidebar.locator(".wt-top").click({ button: "right" });
  await page.getByRole("menuitem", { name: "查看工作区会话" }).click();
  await count(center.locator(".session-item"), 1);
  await row(other).waitFor();
  assert.equal(await center.getByLabel("按项目筛选会话").inputValue(), "wt:" + b.mainWorktree.id);
  await press("Escape");
  await center.waitFor({ state: "hidden" });
  assert.match(await content(), /未发送的原始草稿/);
  const more = [];
  for (let i = 0; i < 7; ++i) more.push(await create("并行任务 " + (i + 1), b.mainWorktree));
  await sidebar.getByRole("button", { name: /的全部会话/ }).click();
  await count(center.locator(".session-item"), 8);
  await count(row(original), 0);
  // Completions under the modal are unread even for its covered foreground tab.
  for (const item of [more[0], original]) server.store.updateAgentSession(item.id, { status: "idle" }, "session.turn.completed");
  await row(more[0]).locator(".message-dot").waitFor();
  await button("结果标为已读", center).click();
  await count(row(more[0]).locator(".message-dot"), 0);
  await center.getByLabel("按项目筛选会话").selectOption("");
  await row(original).locator(".message-dot").waitFor();
  await press("Escape");
  await center.waitFor({ state: "hidden" });
  console.log("Comparing without sharing reused panes and F2 renamed the selected background conversation");
  console.log("The workspace menu and overflow entry target that exact workspace without activating it");
  console.log("Marking filtered results read leaves the other workspace's replies unread");
  await button("团队协作").click();
  await page.locator(".team-navigation").getByRole("button", { name: /^代码评审/ }).click();
  const review = page.getByPlaceholder("简要描述要完成的任务");
  await review.fill("正在编辑的任务标题");
  const goToDraft = async () => {
    await button("会话中心").click();
    await search.fill("架构师");
    await center.locator('[data-session^="draft:"] .session-open').click();
  };
  const guard = page.getByRole("dialog", { name: "离开当前编辑？" });
  await goToDraft();
  await button("返回列表", guard).click();
  await press("Escape");
  await center.waitFor({ state: "hidden" });
  assert.equal(await review.inputValue(), "正在编辑的任务标题");
  await goToDraft();
  await button("放弃修改并前往", guard).click();
  await center.waitFor({ state: "hidden" });
  await until(async () => (await content()).includes("[Mock CLI Reply]"), "Confirmed navigation did not open the draft");
  assert.equal(snapshot().teamPipelines.length, 0);
  console.log("Jumping from a partially edited review to a local draft requires confirmation and never submits the review");
  const { session: child } = await command({
    type: "session.fork", sessionId: original.id, messageId: server.store.listSessionMessages(original.id)[1].id,
    requestId: crypto.randomUUID(),
  });
  await command({ type: "session.update", sessionId: child.id, title: "独立方案" });
  await button("会话中心").click();
  await button(original.title + " 的会话操作", center).click();
  await center.getByRole("menuitem", { name: /查看分叉/ }).click();
  await count(center.locator(".session-item"), 2);
  await row(original).waitFor();
  await row(child).getByText(/分叉自 梳理会话切换逻辑/).waitFor();
  await button("独立方案 的会话操作", center).click();
  await center.getByRole("menuitem", { name: "打开原会话" }).click();
  await center.waitFor({ state: "hidden" });
  await until(async () => (await content()).includes("未发送的原始草稿"), "The fork did not navigate to its real parent");
  assert.equal(server.store.listSessionMessages(child.id).length, 2);
  console.log("A renamed fork is grouped with its direct parent and can open the correct original session");
  // Copy into this disposable page only. Never read or overwrite the OS clipboard.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: {
      async writeText(text) { window.testCopiedSession = text; },
    } });
  });
  const sameA = await create("同名评审");
  const sameB = await create("同名评审");
  await button("会话中心").click();
  await search.fill("同名评审");
  await count(center.locator(".session-item"), 2);
  const copy = async (item, label, expected) => {
    await row(item).getByRole("button", { name: /的会话操作/ }).click();
    await center.getByRole("menuitem", { name: label, exact: true }).click();
    const value = await page.evaluate(() => window.testCopiedSession);
    assert.ok(expected);
    assert.equal(value, expected);
    return value;
  };
  const flowId = await copy(sameA, "复制 Flow ID", sameA.id);
  const nativeId = await copy(sameB, "复制原生会话 ID", sameB.providerSessionId);
  await press("Escape");
  await center.waitFor({ state: "hidden" });
  const source = page.locator(".from-agent").filter({ hasText: "[Mock CLI Reply]" }).first();
  await source.hover();
  await button("交接给智能体", source).click();
  const recipient = handoff.getByLabel("搜索接收方");
  await recipient.fill("同名评审 mock");
  const options = handoff.getByRole("checkbox", { name: "同名评审" });
  await count(options, 2);
  await recipient.fill(flowId);
  await count(options, 1);
  await handoff.locator(".handoff-options .handoff-id").filter({ hasText: flowId.slice(0, 6) }).waitFor();
  await recipient.fill(nativeId);
  await count(options, 1);
  await options.check();
  await handoff.locator(".handoff-recipients .handoff-id").filter({ hasText: sameB.id.slice(0, 6) }).waitFor();
  await recipient.fill("同名评审");
  await count(options, 2);
  await shot("sessions-target-identity");
  await button("写入草稿", handoff).click();
  await handoff.waitFor({ state: "hidden" });
  await button("会话中心").click();
  await search.fill("同名评审");
  await filter("有草稿").click();
  await count(center.locator(".session-item"), 1);
  await row(sameB).waitFor();
  for (const item of [sameA, sameB]) assert.equal(server.store.listSessionMessages(item.id).length, 0);
  console.log("Same-title handoff matched the selected native ID and changed only its local draft");
  console.log("Cross-project decisions, responsive layout, side-by-side Bot handoff and reload recovery passed");
});
