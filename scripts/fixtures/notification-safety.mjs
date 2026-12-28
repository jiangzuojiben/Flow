import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";

export async function checkNoticeSafety(context) {
  const { page, server, session, other, alert, completed, jump, setRequests, selected, offline, reconnect } = context;
  const button = name => page.getByRole("button", { name, exact: true });
  const dialog = name => page.getByRole("dialog", { name, exact: true });
  const guard = dialog("前往通知？");
  const stay = guard.getByRole("button", { name: "继续编辑" });
  const leave = guard.getByRole("button", { name: "放弃修改并前往" });
  const bot = dialog("新建 Bot");
  const queue = dialog("编辑待发消息");
  const row = page.locator('[data-agent="codex"]');
  const newBot = async () => {
    await button("新建 Bot 或群聊").click();
    await page.getByRole("menuitem", { name: "新建 Bot" }).click();
    const name = bot.getByPlaceholder("为 Bot 取名");
    await name.fill("离线草稿");
    await bot.getByPlaceholder("它是谁，负责做什么").fill("测试职责");
    await bot.getByPlaceholder("每行一条，可选").fill("测试规则");
    await name.focus();
    return name;
  };
  const agents = async () => {
    await button("Flow 设置").click();
    await row.locator(".agent-info-button").click();
    await row.locator(".agent-details").waitFor();
  };
  const request = () => ({
    id: randomUUID(), sessionId: other.id, title: "待撤回审批",
    options: [{ optionId: "ok", name: "允许一次", kind: "allow_once" }],
  });
  const approval = (item = request()) => alert("智能体需要审批", () => setRequests([item]));
  const ask = () => alert("智能体正在等待回答", () => setRequests([{
    id: randomUUID(), sessionId: other.id, title: "跨区问题", options: [],
    questions: [{ header: "确认", question: "跨区问题", multiple: false, options: [] }],
  }]));
  const sent = [];
  const expectedModels = new Set();
  page.on("request", req => {
    if (!req.url().endsWith("/api/command") || req.method() !== "POST") return;
    const { type, change, operation } = req.postDataJSON();
    if (type === "session.queue" && operation.action === "edit") return;
    if (type === "agents.update" && change.kind === "profile" && expectedModels.delete(change.patch.model)) return;
    if (/^(agents\.(respond|answer|update)|bot\.save|session\.(send|queue|abort|update)|team\.pipeline\.start|plan\.)/.test(type)) sent.push(type);
  });
  const repeat = async key => {
    // Simulate losing and regaining focus while the key remains down,
    // without ever taking the user's foreground window.
    const count = await page.evaluate(() => {
      const active = document.activeElement;
      active.blur();
      window.dispatchEvent(new FocusEvent("blur"));
      window.dispatchEvent(new FocusEvent("focus"));
      active.focus();
      return window.repeatKeys.length;
    });
    await page.keyboard.down(key);
    await page.keyboard.down(key);
    await page.keyboard.up(key);
    assert.deepEqual(await page.evaluate(n => window.repeatKeys.slice(n), count), [key, key]);
  };
  const botCount = () => server.store.db.prepare("SELECT count(*) AS n FROM role_bots").get().n;
  const originalCount = botCount();
  for (const key of ["Escape", "Enter"]) {
    const input = await newBot();
    const el = await input.elementHandle();
    await (await completed(other))();
    await stay.waitFor();
    await page.keyboard.press(key);
    await guard.waitFor({ state: "hidden" });
    assert.ok(await el.evaluate(node => node.isConnected && node.value === "离线草稿"));
    await (await completed(other))();
    await stay.waitFor();
    assert.ok(await stay.evaluate(node => document.activeElement === node));
    await page.keyboard.down(key);
    await guard.waitFor({ state: "hidden" });
    await pause(600);
    await repeat(key);
    assert.ok(await el.evaluate(node => node.isConnected && node.value === "离线草稿"));
    assert.equal(await bot.getByPlaceholder("它是谁，负责做什么").inputValue(), "测试职责");
    assert.equal(await bot.getByPlaceholder("每行一条，可选").inputValue(), "测试规则");
    // A fresh press after keyup must no longer be trapped.
    await (await completed(other))();
    await stay.waitFor();
    await page.keyboard.press(key);
    await guard.waitFor({ state: "hidden" });
    await page.keyboard.press("Escape");
    await bot.waitFor({ state: "hidden" });
    assert.deepEqual(sent, []);
    assert.equal(botCount(), originalCount);
    console.log("Single, held and released", key, "in Bot passed without writes");
  }
  const editQueue = async () => {
    await button("编辑待发消息").click();
    const input = queue.getByLabel("待发消息内容");
    await input.fill("保持暂停且不保存");
    return input;
  };
  const queued = await editQueue();
  await (await completed(other))();
  await stay.waitFor();
  await page.keyboard.down("Escape");
  await guard.waitFor({ state: "hidden" });
  await repeat("Escape");
  assert.equal(await queued.inputValue(), "保持暂停且不保存");
  await page.keyboard.press("Escape");
  await queue.waitFor({ state: "hidden" });
  const verifyQueue = () => {
    const pending = server.store.getSnapshot().agentSessions.find(s => s.id === session.id).queue;
    assert.ok(pending.paused);
    assert.equal(pending.items.length, 1);
    assert.equal(pending.items[0].preview, "原始队列内容");
    assert.deepEqual(sent, []);
  };
  verifyQueue();
  console.log("Held Escape in paused queue passed");

  // Delay a real settings request until after the next socket has opened.
  // Its HTTP response can update local settings ahead of WebSocket delivery.
  const suspendModel = async () => {
    await agents();
    const model = "fixture-" + randomUUID();
    expectedModels.add(model);
    const path = "**/api/command";
    const matches = req => req.method() === "POST" && req.url().endsWith("/api/command")
      && req.postDataJSON().change?.patch?.model === model;
    let release;
    const wait = new Promise(resolve => { release = resolve; });
    const handler = async route => {
      if (matches(route.request())) await wait;
      await route.continue();
    };
    await page.route(path, handler);
    const reached = page.waitForRequest(matches);
    const field = row.getByLabel("默认模型", { exact: true });
    await field.fill(model);
    await field.press("Enter");
    await reached;
    await button("关闭设置").click();
    return async () => {
      const response = page.waitForResponse(r => matches(r.request()));
      release();
      const saved = await response;
      await page.unroute(path, handler);
      assert.ok(saved.ok());
      await saved.finished();
      await page.waitForFunction(model => window.heldFrames.some(raw =>
        JSON.parse(raw).snapshot?.agentSettings?.profiles?.codex?.model === model), model);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(server.store.getSnapshot().agentSettings.profiles.codex.model, model);
    };
  };
  for (const mode of ["control", "open", "bot", "queue"]) {
    const saveModel = mode === "control" ? null : await suspendModel();
    const click = await approval();
    const input = mode === "bot" ? await newBot() : mode === "queue" ? await editQueue() : null;
    const handle = await input?.elementHandle();
    if (input) {
      await click();
      await leave.waitFor();
    }
    await offline();
    setRequests([]);
    if (!input) await click();
    await page.waitForFunction(() => window.heldFrames.some(raw => JSON.parse(raw).kind === "state.snapshot"));
    assert.equal(server.store.getSnapshot().agentApprovals.length, 0);
    if (saveModel) await saveModel();
    assert.equal(await leave.count(), 0);
    assert.equal(await selected(), session.worktreeId);
    assert.equal(await page.locator(".agent-approval").count(), 0);
    if (handle) assert.ok(await handle.evaluate(el => el.isConnected));
    await reconnect();
    if (input) {
      await guard.filter({ hasText: "已处理" }).waitFor();
      assert.equal(await leave.count(), 0);
      await stay.click();
      assert.ok(await handle.evaluate(el => el.isConnected));
      assert.equal(await input.inputValue(), mode === "bot" ? "离线草稿" : "保持暂停且不保存");
      await page.keyboard.press("Escape");
      await (mode === "bot" ? bot : queue).waitFor({ state: "hidden" });
    } else {
      await page.locator(".toast").filter({ hasText: "已处理" }).waitFor();
    }
    assert.equal(await selected(), session.worktreeId);
    verifyQueue();
    console.log("Initial snapshot barrier passed", mode);
  }

  // Hold two handshakes. Late messages from the first connection and a
  // domain event before the second initial snapshot must not unlock consent.
  const pending = request();
  const inspect = await approval(pending);
  const original = await newBot();
  await inspect();
  await leave.waitFor();
  await offline();
  await page.waitForFunction(() => window.heldFrames.length);
  setRequests([pending]);
  await page.waitForFunction(() => window.heldFrames.some(raw => JSON.parse(raw).kind === "domain.event"));
  await page.evaluate(() => {
    const frame = kind => window.heldFrames.find(raw => JSON.parse(raw).kind === kind);
    window.retired = { socket: window.socket, snapshot: frame("state.snapshot"), event: frame("domain.event") };
  });
  await offline();
  setRequests([{ ...pending, sessionId: session.id }]);
  await page.waitForFunction(() => window.heldFrames.length);
  await page.evaluate(() => {
    const { socket, snapshot, event } = window.retired;
    socket.dispatchEvent(new MessageEvent("message", { data: snapshot }));
    socket.dispatchEvent(new CloseEvent("close"));
    const frames = window.heldFrames;
    delete window.heldFrames;
    window.socket.dispatchEvent(new MessageEvent("message", { data: event }));
    window.heldFrames = frames;
    delete window.retired;
  });
  await page.locator(".status-bar[data-connected=true]").waitFor();
  await guard.filter({ hasText: "重新连接" }).waitFor();
  assert.equal(await leave.count(), 0);
  await reconnect();
  await guard.filter({ hasText: "已处理" }).waitFor();
  setRequests([pending]);
  await (await completed(other))();
  assert.equal(await leave.count(), 0);
  await stay.click();
  assert.equal(await selected(), session.worktreeId);
  assert.equal(await original.inputValue(), "离线草稿");
  setRequests([]);
  await page.keyboard.press("Escape");
  await bot.waitFor({ state: "hidden" });
  console.log("Retired socket, repeated reconnect and changed request target passed");

  const draft = "fixture-" + randomUUID();
  const variable = "DRAFT_" + randomUUID().replaceAll("-", "");
  const checkPrivate = async () => {
    const saved = [
      await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])),
      JSON.stringify(server.store.getSnapshot()),
      JSON.stringify(server.store.db.prepare("SELECT prefs, environment FROM agent_settings").all()),
    ];
    assert.ok(saved.every(text => !text.includes(draft) && !text.includes(variable)));
    assert.deepEqual(sent, []);
    assert.equal(botCount(), originalCount);
  };
  const forms = {
    plans: async () => {
      await button("任务 · 多方案评审").click();
      return [[page.getByPlaceholder("描述要解决的问题"), draft]];
    },
    team: async () => {
      await button("团队协作").click();
      await page.locator(".team-navigation").getByRole("button", { name: /^代码评审/ }).click();
      return [[page.getByPlaceholder("简要描述要完成的任务"), draft], [page.getByPlaceholder("说明要解决的问题、改动范围和验收条件"), draft]];
    },
    env: async () => {
      await agents();
      await row.getByRole("button", { name: "添加变量" }).click();
      return [[row.getByLabel("变量名"), variable], [row.getByLabel("变量值"), draft]];
    },
  };
  for (const [name, open] of Object.entries(forms)) {
    for (const type of ["completion", "question"]) {
      const fields = await open();
      for (const [field, value] of fields) await field.fill(value);
      const nodes = await Promise.all(fields.map(([field]) => field.elementHandle()));
      const stale = await approval();
      setRequests([]);
      await page.locator(".status-item").filter({ hasText: "1 项待审批" }).waitFor({ state: "hidden" });
      await stale();
      await page.locator(".toast").filter({ hasText: "已处理" }).waitFor();
      for (const node of nodes) assert.ok(await node.evaluate(el => el.isConnected));
      assert.equal(await guard.count(), 0);
      const click = type === "completion" ? await completed(other) : await ask();
      await click();
      await leave.waitFor();
      for (const node of nodes) assert.ok(await node.evaluate(el => el.isConnected));
      if (type === "question") {
        await (await completed(other))();
        await offline();
        setRequests([]);
        await guard.filter({ hasText: "重新连接" }).waitFor();
        assert.equal(await leave.count(), 0);
        await reconnect();
        await guard.filter({ hasText: "已处理" }).waitFor();
        assert.equal(await leave.count(), 0);
      }
      await page.keyboard.press(type === "completion" ? "Enter" : "Escape");
      await guard.waitFor({ state: "hidden" });
      assert.equal(await selected(), session.worktreeId);
      for (const node of nodes) assert.ok(await node.evaluate(el => el.isConnected));
      for (const [field, value] of fields) assert.ok(await field.inputValue() === value);
      await checkPrivate();
      await button(name === "env" ? "关闭设置" : "返回工作区").click();
      console.log("Retained", name, type, "without writes");
    }
  }

  // A settings form can cover another draft. Focusing the confirmation
  // must not trigger the model field's usual save-on-blur behavior.
  const [[plan]] = await forms.plans();
  await plan.fill(draft);
  const env = await forms.env();
  for (const [field, value] of env) await field.fill(value);
  const model = row.getByLabel("默认模型", { exact: true });
  await model.fill(draft);
  await (await completed(other))();
  await guard.filter({ hasText: "多方案评审" }).filter({ hasText: "环境变量" }).filter({ hasText: "默认模型" }).waitFor();
  await stay.click();
  assert.ok(await model.inputValue() === draft);
  for (const [field, value] of env) assert.ok(await field.inputValue() === value);
  await checkPrivate();
  await model.press("Escape");
  await button("取消编辑变量").click();
  await button("关闭设置").click();
  assert.ok(await plan.inputValue() === draft);
  await (await approval())();
  await guard.filter({ hasText: "多方案评审" }).waitFor();
  assert.equal(await guard.filter({ hasText: "环境变量" }).count(), 0);
  await leave.focus();
  await page.keyboard.down("Enter");
  await page.locator(".agent-approval:focus").filter({ hasText: "待撤回审批" }).waitFor();
  await button("允许一次").focus();
  await repeat("Enter");
  assert.equal(await selected(), other.worktreeId);
  await checkPrivate();
  console.log("Layered editors, implicit blur save and held Enter over approval passed");

  // A custom model is edited inside a popup with its own focus and Escape
  // handlers. Opening a chat record here neither starts a CLI nor sends text.
  setRequests([]);
  const { session: chat } = await server.executeCommand({
    type: "session.create", worktreeId: session.worktreeId, providerId: "codex", surface: "chat", title: "离线模型编辑",
  });
  await jump(chat);
  await button("模型和推理强度").click();
  const custom = page.getByLabel("指定模型", { exact: true });
  await custom.fill(draft);
  const input = await custom.elementHandle();
  await (await completed(other))();
  await guard.filter({ hasText: "指定模型" }).waitFor();
  await page.keyboard.press("Escape");
  await guard.waitFor({ state: "hidden" });
  assert.ok(await input.evaluate(el => el.isConnected) && await custom.inputValue() === draft);
  await (await completed(other))();
  await leave.click();
  await page.getByRole("tab", { name: other.title, selected: true }).waitFor();
  await agents();
  await model.fill(draft);
  await (await completed(session))();
  await guard.filter({ hasText: "默认模型" }).waitFor();
  await leave.click();
  await page.getByRole("tab", { name: session.title, selected: true }).waitFor();
  await checkPrivate();
  console.log("Model popup and explicit discard without implicit save passed");
}
