import assert from "node:assert/strict";

// Use the real ephemeral request service without starting an agent or a shell.
export async function checkDecisionExperience({ app, page, server, worktreeId }) {
  const { store, executeCommand: command } = server;
  const { approvals } = server.sessions.adapters;
  const controller = new AbortController();
  const button = (name, root = page) => root.getByRole("button", { name, exact: true });
  const chats = [];
  const answers = [];
  const question = "需要检查哪些部分？";
  const names = ["登录", "支付", "注销"];
  const queued = ["先检查文案", "再检查测试"];
  const draft = "普通输入区的草稿";
  const custom = "这是自定义回答，不应留存";
  const sent = [];
  const track = req => {
    if (!req.url().endsWith("/api/command") || req.method() !== "POST") return;
    const { type } = req.postDataJSON();
    if (["agents.answer", "agents.respond", "session.send", "session.abort", "session.queue"].includes(type)) sent.push(type);
  };
  page.on("request", track);
  try {
    for (const name of names) {
      const { session } = await command({ type: "session.create", worktreeId, title: "Flow Mock Chat",
        providerId: "mock", surface: "chat", policy: "plan_readonly" });
      chats.push(session);
      store.insertSessionMessage({ id: "check-" + session.id, sessionId: session.id, role: "user", status: "completed",
        createdAt: new Date().toISOString(), source: "chat", content: "请检查" + name, toolEvents: [] });
      if (name === "支付") {
        for (const prompt of queued) await command({ type: "session.queue", sessionId: session.id, operation: { action: "add", prompt } });
      }
      store.updateAgentSession(session.id, { status: "running" });
      answers.push(approvals.ask(session.id, [
        { header: "选择范围", question, multiple: true,
          options: ["页面交互", "会话管理", "异常场景", "接口响应"].map(label => ({ label, description: "请确认是否包含本项" })) },
        { header: "补充", question: "还有哪些要求？", multiple: false, options: [] },
      ], controller.signal));
    }
    await page.locator(".status-item").filter({ hasText: "3 项待回答" }).click();
    await button("按状态筛选").click();
    await page.getByRole("menuitem", { name: "待回应", exact: true }).click();
    await page.locator(".activity-header").getByText("待回应 · 3 项请求").waitFor();
    const rows = page.locator(".activity-list .activity-item");
    assert.equal(await rows.count(), 3);
    assert.equal(new Set(await rows.locator("strong").allTextContents()).size, 3);
    assert.equal(await rows.filter({ hasText: question }).count(), 3);
    assert.equal(await rows.filter({ hasText: "运行中" }).count(), 0);
    const row = i => page.locator('[data-activity-key="session:' + chats[i].id + '"] .activity-item-btn');
    await row(1).press("Enter");
    const form = page.getByRole("form", { name: "智能体提问" });
    await page.locator(".agent-questions:focus").waitFor();
    const input = page.getByLabel("聊天输入框", { exact: true });
    await input.fill(draft);
    await form.focus();
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win.isVisible()) throw new Error("Decision checks require a hidden window");
      win.setContentSize(1000, 650);
    });
    await page.waitForFunction(() => innerWidth === 1000 && innerHeight === 650);
    const edit = page.getByRole("button", { name: /编辑消息.*2 条待发.*已暂停/ });
    await edit.waitFor();
    const history = async () => {
      await page.evaluate(() => document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))));
      const height = await page.locator(".pane.focused .timeline").evaluate(el => el.clientHeight);
      assert.ok(height >= 200, "Expected at least 200px for history, got " + height);
      return height;
    };
    await form.getByText("第 1 / 2 题").waitFor();
    const first = await history();
    await form.press("1");
    await button("下一题", form).click();
    const answer = form.getByLabel("自定义回答 2");
    await answer.fill(custom);
    const second = await history();
    await edit.press("Enter");
    assert.ok(await input.evaluate(el => el === document.activeElement));
    assert.equal(await input.inputValue(), draft);
    assert.deepEqual(await page.locator(".queued-row .truncate").allTextContents(), queued);
    await page.getByRole("button", { name: /展开提问/ }).press("Enter");
    await page.locator(".agent-questions:focus").waitFor();
    assert.equal(await answer.inputValue(), custom);
    await row(0).click();
    await form.getByText("第 1 / 2 题").waitFor();
    await row(1).click();
    assert.equal(await answer.inputValue(), custom);
    assert.deepEqual(sent, []);
    await button("提交回答", form).click();
    await page.locator(".decision-history summary").filter({ hasText: "已回答" }).waitFor();
    await row(1).waitFor({ state: "detached" });
    assert.deepEqual(await answers[1], [["页面交互"], [custom]]);
    assert.deepEqual(sent, ["agents.answer"]);
    assert.equal(await rows.count(), 2);
    assert.equal(await page.locator(".toast").filter({ hasText: /已处理或已撤回/ }).count(), 0);
    assert.equal(await input.inputValue(), draft);
    await page.reload();
    const log = page.locator(".decision-history");
    // A hidden Windows surface may not paint the restored session until captured.
    await log.locator("summary").waitFor();
    await app.evaluate(async ({ BrowserWindow }) => {
      await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    });
    await log.locator("summary").press("Enter");
    await log.getByRole("list", { name: "只读决定记录" }).waitFor();
    assert.ok((await log.innerText()).includes(question));
    assert.ok((await log.innerText()).includes("页面交互"));
    assert.equal(await log.getByRole("button").count(), 0);
    assert.equal(await page.evaluate(text => JSON.stringify([localStorage, sessionStorage]).includes(text), custom), false);
    assert.deepEqual(sent, ["agents.answer"]);

    // A second request must be addressable without accepting either one.
    const detail = "检查内容\n".repeat(180) + "末行仅用于核对";
    const permission = approvals.request({ sessionId: chats[0].id, title: "核对工具操作", detail,
      options: [{ optionId: "fixture-reject", kind: "reject_once", name: "拒绝" }] }, controller.signal);
    await page.locator(".status-item").filter({ hasText: "3 项待回应" }).click();
    const extra = page.locator('[data-activity-key="session:' + chats[0].id + '"] .activity-extra-request');
    await extra.press("Enter");
    const card = page.locator(".agent-approval:focus").filter({ hasText: "核对工具操作" });
    await card.waitFor();
    await card.press("Enter");
    await button("收起审批").click();
    await page.getByRole("button", { name: /展开审批/ }).press("Enter");
    await card.waitFor();
    const content = page.getByLabel("审批内容", { exact: true });
    assert.equal(await content.locator("pre").textContent(), detail);
    await content.press("End");
    await page.waitForFunction(() => {
      const el = document.querySelector(".approval-content");
      return el && el.scrollHeight > el.clientHeight && el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
    });
    await history();
    assert.deepEqual(sent, ["agents.answer"]);
    await button("拒绝", page.locator(".agent-approval")).click();
    await extra.waitFor({ state: "detached" });
    await page.locator(".decision-history summary").filter({ hasText: "已拒绝" }).waitFor();
    assert.equal(await permission, "fixture-reject");
    assert.deepEqual(sent, ["agents.answer", "agents.respond"]);
    assert.equal(await page.evaluate(() => /fixture-reject|末行仅用于核对/.test(JSON.stringify(localStorage))), false);
    assert.equal(await page.locator(".toast").filter({ hasText: /已处理或已撤回/ }).count(), 0);
    console.log("Three requests → two, receipt reload and keyboard restore passed. History heights:", first, second);
  } finally {
    page.off("request", track);
    controller.abort();
    for (const chat of chats) store.updateAgentSession(chat.id, { status: "idle" });
  }
}
