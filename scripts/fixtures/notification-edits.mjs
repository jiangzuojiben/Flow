import assert from "node:assert/strict";
import { checkNoticeSafety } from "./notification-safety.mjs";
import { checkNoticeCancellation } from "./notification-cancel.mjs";

export async function checkNotificationEdits({ page, server, first, session, click, titles, expectTitles, selected, setRequests }) {
  const { session: other } = await server.executeCommand({
    type: "session.create", worktreeId: first.id, providerId: "mock", surface: "chat", title: "另一工作区",
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const activity = async () => {
    if (!await page.locator(".activity-inbox").isVisible()) {
      await page.getByRole("button", { name: /^活动 · .*项待处理/ }).click();
    }
    await page.locator(".activity-inbox").waitFor();
  };
  const tab = chat => page.getByRole("tab", { name: chat.title, selected: true });
  const dialog = name => page.getByRole("dialog", { name, exact: true });
  const sent = [];
  page.on("request", req => {
    if (!req.url().endsWith("/api/command") || req.method() !== "POST") return;
    const { type, operation } = req.postDataJSON();
    if (["agents.answer", "agents.respond", "session.send", "session.abort", "bot.save", "gate.resolve"].includes(type)
        || type === "session.queue" && operation.action !== "edit") sent.push(type);
  });
  const verifyPrivate = async () => {
    const drafts = /保留我的回答|只属于第二个问题|未提交的|只改写不保存/;
    const saved = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    assert.doesNotMatch(saved, drafts);
    assert.doesNotMatch(JSON.stringify(server.store.getSnapshot()), drafts);
    assert.deepEqual(sent, []);
  };
  const alert = async (title, trigger) => {
    const before = await titles();
    trigger();
    await expectTitles([...before, "Flow · " + title]);
    return () => click(before.length);
  };
  const completed = chat => alert("智能体任务完成", () => server.store.updateAgentSession(chat.id, {}, "session.turn.completed"));
  const jump = async chat => {
    await (await completed(chat))();
    await tab(chat).waitFor();
    assert.equal(await selected(), chat.worktreeId);
  };
  const question = id => ({
    id, sessionId: session.id, title: id, options: [], questions: [
      { header: "范围", question: id, multiple: true, options: [{ label: "只读检查" }] },
    ],
  });
  const confirmation = dialog("前往通知？");
  const stay = confirmation.getByRole("button", { name: "继续编辑" });
  const leave = confirmation.getByRole("button", { name: "放弃修改并前往" });
  const checkGuard = async title => {
    await confirmation.filter({ hasText: title }).waitFor();
    await leave.waitFor();
    assert.ok(await stay.evaluate(el => document.activeElement === el));
    assert.equal(await page.locator('dialog[open][aria-label="前往通知？"]').count(), 1);
  };
  const cancel = async key => {
    await page.keyboard.press(key);
    await confirmation.waitFor({ state: "hidden" });
  };
  const offline = async () => {
    await page.evaluate(() => { window.heldFrames = []; window.socket.close(); });
    await page.locator(".status-bar[data-connected=false]").waitFor();
  };
  const reconnect = async () => {
    await page.waitForFunction(() => window.heldFrames.length > 0);
    await page.evaluate(() => {
      const frames = window.heldFrames;
      delete window.heldFrames;
      for (const data of frames) window.socket.dispatchEvent(new MessageEvent("message", { data }));
    });
  };

  // Switch between two live requests on the same session, including an inbox
  // round trip that unmounts the entire composer.
  const a = question("question-A");
  const b = question("question-B");
  const openA = await alert("智能体正在等待回答", () => setRequests([a]));
  const openB = await alert("智能体正在等待回答", () => setRequests([a, b]));
  await jump(session);
  const form = page.getByRole("form", { name: "智能体提问" });
  const choice = form.getByRole("checkbox", { name: "只读检查" });
  const answer = form.getByLabel("自定义回答 1");
  await form.filter({ hasText: a.title }).waitFor();
  await choice.check();
  await answer.fill("保留我的回答");
  await openB();
  await form.filter({ hasText: b.title }).waitFor();
  assert.equal(await choice.isChecked(), false);
  assert.equal(await answer.inputValue(), "");
  await answer.fill("只属于第二个问题");
  await openA();
  await form.filter({ hasText: a.title }).waitFor();
  assert.ok(await choice.isChecked());
  assert.equal(await answer.inputValue(), "保留我的回答");
  await activity();
  await page.locator(".activity-extra-request").filter({ hasText: b.title }).click();
  assert.equal(await answer.inputValue(), "只属于第二个问题");
  assert.equal(await choice.isChecked(), false);
  await verifyPrivate();
  setRequests([]);
  await form.waitFor({ state: "hidden" });
  setRequests([a]);
  await form.filter({ hasText: a.title }).waitFor();
  assert.equal(await answer.inputValue(), "");
  assert.equal(await choice.isChecked(), false);
  setRequests([]);
  await form.waitFor({ state: "hidden" });
  assert.deepEqual(sent, []);
  console.log("Question draft isolation and removal passed");

  // The original queue editor stays mounted beneath the confirmation. Neither
  // cancel path may save the draft or implicitly resume a paused queue.
  await server.executeCommand({ type: "session.queue", sessionId: session.id, operation: { action: "add", prompt: "原始队列内容" } });
  await button("编辑待发消息").click();
  const queued = page.getByLabel("待发消息内容");
  await queued.fill("只改写不保存");
  const editor = await queued.elementHandle();
  const verifyQueue = () => {
    const queue = server.store.getSnapshot().agentSessions.find(s => s.id === session.id).queue;
    assert.ok(queue.paused);
    assert.equal(queue.items.length, 1);
    assert.equal(queue.items[0].preview, "原始队列内容");
    assert.deepEqual(sent, []);
  };
  for (const key of ["Escape", "Enter"]) {
    await (await completed(other))();
    await checkGuard("编辑待发消息");
    assert.ok(await editor.evaluate(el => el.isConnected && el.value === "只改写不保存"));
    await cancel(key);
    assert.equal(await queued.inputValue(), "只改写不保存");
    assert.equal(await selected(), session.worktreeId);
    verifyQueue();
  }
  await verifyPrivate();
  await (await completed(other))();
  await checkGuard("编辑待发消息");
  await leave.click();
  await tab(other).waitFor();
  assert.equal(await selected(), first.id);
  await jump(session);
  await button("编辑待发消息").click();
  assert.equal(await queued.inputValue(), "原始队列内容");
  await dialog("编辑待发消息").getByRole("button", { name: "取消" }).click();
  verifyQueue();
  console.log("Queue edit cancellation, explicit discard and pause state passed");

  // Switching worktrees leaves the gate and its local note untouched.
  const note = page.getByRole("region", { name: "待决目标", exact: true }).getByRole("textbox");
  const openGate = async () => {
    await activity();
    if (!await note.isVisible()) await page.locator(".activity-item-btn").filter({ hasText: "待决目标" }).click();
  };
  await openGate();
  await note.fill("未提交的决定说明");
  await jump(other);
  await openGate();
  assert.equal(await note.inputValue(), "未提交的决定说明");
  assert.equal(server.store.getSnapshot().decisionGates.find(g => g.id === "gate").status, "needs_you");
  await verifyPrivate();
  console.log("Pending decision note retention passed");
  await page.locator(".rail").getByRole("button", { name: "工作区", exact: true }).click();

  // A click during disconnection must protect the form edited AFTER the
  // click, even if the WebSocket has opened before the snapshot arrives.
  const stale = await alert("智能体正在等待回答", () => setRequests([question("withdrawn-question")]));
  await button("1 项待处理").waitFor();
  setRequests([]);
  await button("1 项待处理").waitFor({ state: "hidden" });
  const delayed = await completed(session);
  await offline();
  await delayed();
  await button("新建 Bot 或群聊").click();
  await page.getByRole("menuitem", { name: "新建 Bot" }).click();
  const bot = dialog("新建 Bot");
  const name = bot.getByPlaceholder("为 Bot 取名");
  const prompt = bot.getByPlaceholder("它是谁，负责做什么");
  const rule = bot.getByPlaceholder("每行一条，可选");
  await name.fill("未提交的助手");
  await prompt.fill("未提交的提示词");
  await rule.fill("未提交的规则");
  const original = await name.elementHandle();
  const intact = async () => {
    assert.ok(await original.evaluate(el => el.isConnected));
    assert.equal(await selected(), first.id);
    assert.equal(await name.inputValue(), "未提交的助手");
    assert.equal(await prompt.inputValue(), "未提交的提示词");
    assert.equal(await rule.inputValue(), "未提交的规则");
    assert.deepEqual(sent, []);
  };
  await reconnect();
  await checkGuard("新建 Bot");
  await cancel("Escape");
  await intact();
  await stale();
  await page.locator(".toast").filter({ hasText: "已处理" }).waitFor();
  assert.equal(await confirmation.count(), 0);
  await intact();
  await name.focus();
  await (await completed(session))();
  await checkGuard("新建 Bot");
  await cancel("Enter");
  await intact();

  // A second click must not replace the target of an open confirmation.
  // Withdrawing the first request while offline revokes the jump.
  const open = await alert("智能体正在等待回答", () => setRequests([question("live-question")]));
  await open();
  await checkGuard("新建 Bot");
  await (await completed(session))();
  await checkGuard("新建 Bot");
  await offline();
  await confirmation.filter({ hasText: "重新连接" }).waitFor();
  assert.equal(await leave.count(), 0);
  setRequests([]);
  await reconnect();
  await confirmation.filter({ hasText: "已处理" }).waitFor();
  assert.equal(await leave.count(), 0);
  await stay.click();
  await intact();
  await verifyPrivate();

  // Explicitly leaving the form may open an approval, never accept it.
  const approval = { sessionId: session.id, id: "after-edit", title: "等待明确批准",
    options: [{ optionId: "ok", name: "允许一次", kind: "allow_once" }] };
  const inspect = await alert("智能体需要审批", () => setRequests([approval]));
  await inspect();
  await checkGuard("新建 Bot");
  await leave.click();
  await tab(session).waitFor();
  assert.equal(await selected(), session.worktreeId);
  assert.equal(await bot.count(), 0);
  await page.locator(".agent-approval:focus").filter({ hasText: approval.title }).waitFor();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await button("允许一次").waitFor();
  assert.deepEqual(sent, []);
  console.log("Bot editor, deferred clicks, withdrawal, duplicate clicks and no implicit writes passed");
  setRequests([]);
  await page.locator(".agent-approval").waitFor({ state: "hidden" });
  await checkNoticeSafety({ page, server, session, other, alert, completed, jump, setRequests, selected, offline, reconnect });
  await checkNoticeCancellation({ page, server, session, other, alert, completed, setRequests, selected, offline, reconnect });
}
