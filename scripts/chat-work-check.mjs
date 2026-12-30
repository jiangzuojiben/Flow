// Run after npm run build. Cross-feature check with a local RPC fixture and Flow Mock.
import assert from "node:assert/strict";
import { join } from "node:path";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

await withDesktopHarness({ offlineAgents: true, failureName: "chat-work" }, async ctx => {
  const { page, server, dir, button, composer, press, snapshot, until, offlineAgent } = ctx;
  await ctx.importProjectViaPath();
  const change = change => server.executeCommand({ type: "agents.update", change });
  await change({ kind: "profile", id: "codex", patch: { enabled: true, command: offlineAgent,
    args: "--test-questions --test-recommended --test-live-progress", permission: "worktree_write", surface: "chat" } });
  await change({ kind: "environment", id: "codex", name: "CODEX_HOME", value: join(dir, "codex") });
  await change({ kind: "defaults", patch: { preferred: "codex" } });
  await press("Control+,");
  await button("默认智能体").filter({ hasText: "Codex" }).waitFor();
  await button("关闭设置").click();
  await press("Control+Shift+U");
  await page.getByText("开始与 Codex 聊天").waitFor();
  const send = async prompt => {
    await composer.fill(prompt);
    await composer.press("Enter");
    await until(async () => !await composer.inputValue(), "Input was not accepted");
  };
  const log = page.getByRole("log", { name: "聊天记录" });
  const form = page.getByRole("form", { name: "智能体提问" });
  const session = () => snapshot().agentSessions[0];
  const draft = "DRAFT-831 不带入其他任务";
  const privateAnswer = "CUSTOM-491 仅供本次回答";
  const secret = /DRAFT-831|CUSTOM-491|需要检查哪些部分|登录页面|QUEUED-712/;

  await send("请检查支付流程，先确认范围。");
  await form.waitFor();
  await button("1 项待处理").click();
  await page.locator(".activity-item-btn").filter({ hasText: "待回答" }).click();
  await form.waitFor();
  assert.equal(snapshot().agentApprovals.length, 1);
  await send("QUEUED-712 第一项");
  await send("QUEUED-712 第二项");
  await until(() => session().queue?.items.length === 2, "Missing queued prompts");
  await button("暂停队列").click();
  await until(() => session().queue?.paused, "Queue did not pause");
  await composer.fill(draft);
  await ctx.resize(1000, 650);
  await until(async () => (await log.boundingBox())?.height >= 200, "Small window lost its reading area");
  const unfold = page.getByRole("button", { name: /展开提问/ });
  await unfold.waitFor();
  assert.ok(await composer.evaluate(el => el === document.activeElement));
  await unfold.click();
  await form.getByRole("radio", { name: /登录页面/ }).click();
  await form.getByLabel("自定义回答 2").fill(privateAnswer);
  await ctx.resize(1366, 768);
  assert.equal(await form.getByLabel("自定义回答 2").inputValue(), privateAnswer);
  await button("提交回答", form).click();
  await form.waitFor({ state: "hidden" });
  await log.getByText(/已收到回答/).first().waitFor();
  assert.equal(await composer.inputValue(), draft);
  assert.equal(session().queue?.paused, true);
  assert.equal(session().queue?.items.length, 2);
  assert.equal(snapshot().agentApprovals.length, 0);
  assert.doesNotMatch(JSON.stringify(server.sessions.listMessages(session().id)), secret);
  assert.ok(!await page.evaluate(t => JSON.stringify(localStorage).includes(t), privateAnswer));

  await page.reload();
  await log.locator(".decision-history summary").waitFor();
  await ctx.shot("chat-work-reloaded");
  await composer.focus();
  await press("Control+f");
  const find = page.getByPlaceholder("在聊天中查找");
  await find.fill("登录页面");
  const count = page.locator(".inline-find small");
  await until(async () => (await count.innerText()).trim() === "1/1", "Receipt was not searchable after reload");
  await log.getByText(/登录页面/).first().waitFor();
  await find.fill(privateAnswer);
  await until(async () => (await count.innerText()).trim() === "0", "Free text leaked into search");
  await find.press("Escape");
  assert.equal(await composer.inputValue(), draft);

  // Even after a local search reveals the answer it must not join other prompts.
  const response = log.locator(".from-agent").filter({ hasText: "已收到回答" });
  await button("交接给智能体", response).click();
  const handoff = await page.getByLabel("交接内容", { exact: true }).inputValue();
  assert.match(handoff, /已收到回答/);
  assert.doesNotMatch(handoff, secret);
  await press("Escape");

  const mock = server.sessions.adapters.get("mock");
  const original = mock.runTurn.bind(mock);
  const requests = [];
  mock.runTurn = (req, emit, signal) => {
    requests.push(req.prompt);
    return original(req, emit, signal);
  };
  const proposals = [];
  page.on("request", req => {
    if (req.method() !== "POST" || !req.url().includes("/api/command")) return;
    const body = req.postDataJSON();
    if (body.type === "ticket.split.propose") proposals.push({ path: new URL(req.url()).pathname, body });
  });
  await button("拆单").click();
  const propose = page.getByRole("dialog", { name: "AI 拆单" });
  await propose.getByLabel("拆单智能体").selectOption("mock");
  assert.equal(requests.length, 0);
  assert.equal(proposals.length, 0);
  assert.ok(!await propose.getByLabel("带入未发送文字").isChecked());
  assert.doesNotMatch(await propose.getByLabel("将发送的对话正文").innerText(), secret);
  await button("生成草稿", propose).dblclick();
  await button("转为分派草稿", propose).waitFor();
  assert.equal(requests.length, 1);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].path, "/api/command/scoped");
  assert.doesNotMatch(JSON.stringify(proposals[0]), secret);
  assert.match(requests[0], /检查支付流程/);
  assert.doesNotMatch(requests[0], secret);
  await press("Escape");
  assert.equal(snapshot().teamTickets.length, 0);
  assert.equal(await composer.inputValue(), draft);
  assert.equal(session().queue?.items.length, 2);
  assert.equal(session().queue?.paused, true);
  console.log("Local decision search, small window, handoff, split and queue isolation passed");
});

await withDesktopHarness({ failureName: "chat-queue" }, async ctx => {
  const { button, composer, page, press, server, snapshot, until, dialog } = ctx;
  await server.executeCommand({ type: "agents.update", change: { kind: "defaults", patch: { preferred: "mock" } } });
  await ctx.importProjectViaPath();
  await page.getByText("开始与 Flow Mock 聊天").waitFor();
  const send = async text => {
    await composer.fill(text);
    await composer.press("Enter");
    await until(async () => !await composer.inputValue(), "Input was not accepted");
  };
  const sent = [];
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  server.sessions.adapters.get("mock").runTurn = async (req, emit, signal) => {
    sent.push(req.prompt);
    if (sent.length === 1) await Promise.race([hold, new Promise(r => signal.addEventListener("abort", r, { once: true }))]);
    const text = req.prompt === two ? "先查空**队列**。\n\n再查**空队列**。" : "已核对。";
    emit({ type: "text_delta", text });
    return { outputText: text, durationMs: 10, providerSessionId: req.providerSessionId, exitCode: 0 };
  };
  const queue = () => snapshot().agentSessions[0]?.queue;
  const paused = value => until(() => queue()?.paused === value, "Unexpected pause state");
  const one = "核对文档内容。" + "含有独立的边界条件。".repeat(24) + "全文末尾 Q-369";
  const two = "再列出验证步骤。";
  const first = page.locator(".queued-row").first();
  const edit = async () => {
    await button("编辑待发消息", first).click();
    await dialog.getByLabel("待发消息内容").waitFor();
    await paused(true);
    assert.ok(await dialog.getByLabel("保持暂停").isChecked());
  };
  const resume = dialog.getByLabel("继续原队列");
  const cancel = async () => {
    await button("取消", dialog).click();
    await dialog.waitFor({ state: "hidden" });
  };
  try {
    await send("保持本轮进行中。");
    await until(() => sent.length === 1, "Missing initial request");
    await send(one);
    await send(two);
    await until(() => queue()?.items.length === 2, "Queue did not accept both messages");
    const rows = queue().items;
    assert.ok(rows[0].preview.length < one.length);
    await composer.fill("本地草稿 Q-922");
    await first.locator("button.truncate").click();
    const preview = dialog.getByLabel("待发消息全文");
    await preview.waitFor();
    assert.equal(await preview.inputValue(), one);
    assert.ok(await preview.evaluate(el => el.readOnly));
    assert.equal(queue().paused, false);
    assert.deepEqual(queue().items, rows);
    await press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await edit();
    await resume.waitFor();
    await resume.check();
    await cancel();
    await paused(false);
    assert.deepEqual(queue().items, rows);
    await edit();
    await cancel();
    await paused(true);
    await edit();
    assert.equal(await resume.count(), 0);
    await cancel();
    await paused(true);
    await button("继续发送").click();
    await paused(false);
    await button("暂停队列").click();
    await paused(true);
    await edit();
    assert.equal(await resume.count(), 0);
    await cancel();
    await paused(true);
    await button("继续发送").click();
    await paused(false);
    await edit();
    const changed = "改为核对验收条件。";
    await dialog.getByLabel("待发消息内容").fill(changed);
    await resume.check();
    await button("保存", dialog).click();
    await dialog.waitFor({ state: "hidden" });
    await paused(false);
    assert.deepEqual(queue().items.map(item => item.id), rows.map(item => item.id));
    assert.equal(queue().items[0].preview, changed);
    assert.equal(queue().items[1].preview, two);
    assert.equal(sent.length, 1);
    await first.locator("button.truncate").click();
    await preview.waitFor();
    release();
    await until(() => sent.length === 3 && snapshot().agentSessions[0].status === "idle", "Queue did not drain", 15000);
    assert.deepEqual(sent.slice(1), [changed, two]);
    await dialog.getByRole("status").filter({ hasText: "已离开队列" }).waitFor();
    assert.equal(await preview.inputValue(), changed);
    await press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await composer.inputValue(), "本地草稿 Q-922");
    assert.equal(queue()?.items.length ?? 0, 0);
    console.log("Read-only preview, explicit edit choices, manual pause and ordered delivery passed");

    // Both occurrences are in the same message. The first crosses Markdown
    // nodes. Navigation must preserve both the message id and the occurrence.
    const repeated = page.locator(".from-agent .message-body strong").filter({ hasText: /^空队列$/ });
    const selectRepeat = async () => {
      await repeated.scrollIntoViewIfNeeded();
      const { x, y, height, width } = await repeated.boundingBox();
      await page.mouse.move(x + 1, y + height / 2);
      await page.mouse.down();
      await page.mouse.move(x + width - 1, y + height / 2, { steps: 6 });
      await page.mouse.up();
      await page.getByRole("group", { name: "选区操作" }).waitFor();
      assert.equal(await page.evaluate(() => getSelection().toString()), "空队列");
    };
    const verifyRepeat = async () => {
      await button("定位原文").click();
      const found = page.locator(".pane.focused .inline-find");
      await found.waitFor();
      assert.equal(await found.locator("small").innerText(), "2/2");
      await until(() => repeated.evaluate(el => [...CSS.highlights.get("chat-hit") ?? []]
        .some(range => range.toString() === "空队列" && el.contains(range.startContainer))),
      "Selected occurrence was lost");
      assert.equal(await page.locator(".pane.focused").getByLabel("聊天输入框", { exact: true }).inputValue(), "本地草稿 Q-922");
    };
    await selectRepeat();
    await button("引用").click();
    await verifyRepeat();
    await button("关闭查找").click();
    await button("取消引用").click();
    await selectRepeat();
    await button("交接选段").click();
    await dialog.getByRole("group", { name: "新建智能体聊天" }).getByRole("checkbox", { name: "Flow Mock" }).check();
    await dialog.getByLabel("与来源并排打开").check();
    await dialog.getByLabel("补充交接要求").fill("检查重复命中");
    await button("写入草稿").click();
    const review = page.locator(".pane.focused").getByLabel("聊天输入框", { exact: true });
    await page.locator(".pane.focused .draft-source").waitFor();
    const prepared = await review.inputValue();
    assert.match(prepared, /> 空队列\n\n检查重复命中$/);
    assert.doesNotMatch(prepared, /先查|再查|Q-922|occurrence|messageId/);
    await review.fill(prepared + "，保留原文");
    await selectRepeat();
    await button("只读追问").click();
    const side = page.getByLabel("只读追问", { exact: true });
    await side.fill("追问草稿 Q-923");
    await verifyRepeat();
    await side.waitFor({ state: "hidden" });
    await until(() => page.locator(".pane.focused .inline-find input")
      .evaluate(el => document.activeElement === el), "The side question took focus from the source");
    await button("返回评审草稿").click();
    await page.locator(".pane.focused .draft-source").waitFor();
    assert.equal(await review.inputValue(), prepared + "，保留原文");
    // The resume button yields its space to inline find until find is closed.
    await button("关闭查找").click();
    await button("恢复只读追问").click();
    assert.equal(await side.inputValue(), "追问草稿 Q-923");
    await button("丢弃追问").click();
    assert.equal(snapshot().agentSessions.length, 1);
    assert.deepEqual(sent.slice(1), [changed, two]);
    console.log("Quote, handoff and return to an unsent draft preserved the selected second occurrence");
  } finally { release(); }
});
