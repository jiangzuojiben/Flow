import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

async function until(check) {
  const end = Date.now() + 10000;
  while (!check()) {
    if (Date.now() > end) throw new Error("Offline agent state did not converge");
    await pause(25);
  }
}

// Hold just the response. The runtime must have performed the real queue
// operation before a native click is delivered.
async function duringQueueResponse(page, action, start, check) {
  let release;
  const handle = async route => {
    const req = route.request();
    const data = req.method() === "POST" && req.postDataJSON();
    if (data.type !== "session.queue" || data.operation.action !== action) return route.continue();
    const response = await route.fetch();
    assert.ok(response.ok());
    release = () => route.fulfill({ response });
  };
  await page.route("**/api/command", handle);
  try {
    await start();
    await until(() => release);
    await check();
  } finally {
    await release?.();
    await page.unroute("**/api/command", handle);
  }
}

export async function checkNotificationModals({ root, page, server, first, original, destination, click, titles, expectTitles, selected }) {
  const command = server.executeCommand;
  const snapshot = () => server.store.getSnapshot();
  const button = name => page.getByRole("button", { name, exact: true });
  const dialog = name => page.getByRole("dialog", { name, exact: true });
  const guard = dialog("前往通知？");
  const stay = guard.getByRole("button", { name: "继续编辑" });
  const leave = guard.getByRole("button", { name: "放弃修改并前往" });
  const edit = dialog("编辑待发消息");
  const text = edit.getByLabel("待发消息内容");
  const preview = dialog("offline.png");
  const ui = page.getByLabel("聊天输入框", { exact: true });
  const alert = async (title, run) => {
    const before = await titles();
    await run();
    await expectTitles([...before, "Flow · " + title]);
    return () => click(before.length);
  };
  const completed = chat => alert("智能体任务完成", () =>
    server.store.updateAgentSession(chat.id, {}, "session.turn.completed"));
  const tab = chat => page.getByRole("tab", { name: chat.title, selected: true });
  const select = wt => page.locator('[data-worktree="' + wt.id + '"]').click();

  const win = process.platform === "win32";
  const fixture = join(root, win ? "Notification Agent.cmd" : "Notification Agent");
  const cli = '"' + process.execPath + '" "' + resolve("scripts/fixtures/notification-agent.mjs") + '" "' + root + '"';
  writeFileSync(fixture, win ? "@echo off\r\nsetlocal DisableDelayedExpansion\r\n" + cli + " %*\r\n"
    : '#!/bin/sh\nexec ' + cli + ' "$@"\n', { mode: 0o755 });
  await command({ type: "agents.update", change: { kind: "profile", id: "claude", patch: {
    command: fixture, enabled: true, surface: "chat", permission: "ask",
  } } });
  await command({ type: "agents.update", change: { kind: "environment", id: "claude",
    name: "CLAUDE_CONFIG_DIR", value: join(root, "claude") } });
  assert.equal(snapshot().installedAgents.find(a => a.providerId === "claude").binaryPath, fixture);
  const { session } = await command({ type: "session.create", worktreeId: original.id,
    providerId: "claude", policy: "ask", surface: "chat", title: "通知弹窗检查" });
  const { session: other } = await command({ type: "session.create", worktreeId: first.id,
    providerId: "mock", surface: "chat", title: "通知跨区对照" });
  const current = () => snapshot().agentSessions.find(s => s.id === session.id);
  const requests = () => snapshot().agentApprovals.filter(r => r.sessionId === session.id);
  const queue = () => server.store.db.prepare("SELECT id, content, position, paused FROM queued_prompts " +
    "WHERE session_id = ? ORDER BY position").all(session.id);
  await (await completed(session))();
  await tab(session).waitFor();
  assert.equal(current().policy, "ask");
  assert.equal(snapshot().agentSettings.profiles.claude.command, fixture);
  await page.getByLabel("选择附件").setInputFiles({ name: "offline.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=", "base64") });
  await ui.fill("离线请求");
  await alert("智能体正在等待回答", () => button("发送").click());
  await page.locator(".agent-approval").filter({ hasText: "离线问题 0" }).waitFor();
  for (const prompt of ["第一条", "第二条"]) {
    await ui.fill(prompt);
    await button("加入待发队列").click();
    await page.locator(".queued-row").filter({ hasText: prompt }).waitFor();
  }
  await button("暂停队列").click();
  await button("继续发送").waitFor();
  const rows = queue();
  assert.deepEqual(rows.map(r => [r.position, r.content, r.paused]), [[1, "第一条", 1], [2, "第二条", 1]]);
  const writes = [];
  page.on("request", req => {
    if (req.method() !== "POST" || !req.url().endsWith("/api/command")) return;
    const { type, operation } = req.postDataJSON();
    if (type === "session.queue" && operation.action !== "edit") writes.push(operation.action);
    if (["session.send", "session.abort", "session.update", "agents.answer", "agents.respond"].includes(type)) writes.push(type);
  });
  let index = 0;
  const signal = kind => writeFileSync(join(root, "next-" + (++index) + "-" + kind), "");
  const pending = async kind => {
    const question = kind === "question";
    const open = await alert(question ? "智能体正在等待回答" : "智能体需要审批", () => signal(kind));
    const list = requests();
    assert.equal(list.length, 2);
    const label = question ? "离线问题 " + index : "review-" + index + ".txt";
    assert.ok((list[1].questions?.[0].question ?? list[1].detail).includes(label));
    return { open, label, question, ids: list.map(r => r.id) };
  };
  const withdraw = async () => {
    signal("withdraw");
    await until(() => requests().length === 1);
    await page.locator(".agent-approval").filter({ hasText: "离线问题 0" }).waitFor();
  };
  const assertState = () => {
    assert.deepEqual(queue(), rows);
    const stored = server.store.db.prepare("SELECT policy, status FROM agent_sessions WHERE id = ?").get(session.id);
    assert.equal(stored.policy, "ask");
    assert.equal(stored.status, "running");
    assert.deepEqual(writes, []);
    assert.ok(!existsSync(join(root, "unexpected-response")));
  };
  const openQueue = async () => {
    await button("编辑待发消息").first().click();
    await edit.waitFor();
    assert.equal(await text.inputValue(), "第一条");
  };
  const openImage = async () => {
    await page.locator(".message-images button").filter({ has: page.locator('[alt="offline.png"]') }).click();
    await preview.waitFor();
  };
  const verify = async (name, target) => {
    const card = page.locator(".agent-approval").filter({ hasText: target.label });
    await page.locator(".agent-approval:focus").filter({ hasText: target.label }).waitFor();
    assert.equal(await page.locator(":modal").count(), 0);
    const field = target.question ? card.locator('input[type="text"]') : card.locator("button").filter({ hasText: "允许一次" });
    const hit = await field.evaluate(el => {
      const b = el.getBoundingClientRect();
      const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return el.contains(at);
    });
    assert.ok(hit, name + " target center is obstructed");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await field.click({ trial: true });
    if (target.question) {
      await field.click();
      await page.keyboard.type("local");
      assert.equal(await field.inputValue(), "local");
    } else await field.focus();
    assert.ok(await field.evaluate(el => el === document.activeElement));
    assert.deepEqual(requests().map(r => r.id), target.ids);
    assert.equal(await selected(), original.id);
    assertState();
    await withdraw();
    console.log(name, "focus, hit test, queue and permissions passed");
  };

  const firstQuestion = await pending("question");
  await openQueue();
  await firstQuestion.open();
  await verify("Question before queue editor", firstQuestion);
  for (const kind of ["question", "approval", "undo", "dirty", "image"]) {
    if (kind === "image") await openImage();
    else await openQueue();
    if (kind === "dirty" || kind === "undo") await text.fill("尚未保存");
    if (kind === "undo") await text.fill("第一条");
    const target = await pending(kind === "approval" ? "approval" : "question");
    await target.open();
    if (kind === "dirty") await leave.click();
    await verify(kind, target);
  }

  // Do not dismiss a surface until live state permits the jump. Conversely,
  // never allow the original edit response to cover an already focused card.
  const holdReconnect = async () => {
    await page.evaluate(() => { window.heldFrames = []; window.socket.close(); });
    await page.waitForFunction(() => window.heldFrames.some(data => JSON.parse(data).kind === "state.snapshot"));
  };
  const releaseSnapshot = () => page.evaluate(() => {
    const frames = window.heldFrames;
    delete window.heldFrames;
    for (const data of frames) window.socket.dispatchEvent(new MessageEvent("message", { data }));
  });
  const toast = message => page.locator(".toast").filter({ hasText: message });
  const waiting = await pending("approval");
  await openQueue();
  await holdReconnect();
  await waiting.open();
  await toast("正在连接").waitFor();
  assert.ok(await text.evaluate(el => el === document.activeElement));
  await releaseSnapshot();
  await verify("Reconnect with clean editor", waiting);

  const expired = await pending("question");
  await openQueue();
  await text.fill("保留编辑");
  const input = await text.elementHandle();
  await expired.open();
  await guard.filter({ hasText: "编辑待发消息" }).waitFor();
  await (await completed(other))();
  await withdraw();
  await guard.filter({ hasText: "已处理" }).waitFor();
  assert.equal(await leave.count(), 0);
  await stay.click();
  assert.ok(await input.evaluate(el => el.isConnected && el.value === "保留编辑"));
  assert.equal(await selected(), original.id);
  assertState();
  const retry = await pending("approval");
  await retry.open();
  await leave.waitFor();
  await page.keyboard.press("Escape");
  await guard.waitFor({ state: "hidden" });
  assert.ok(await input.evaluate(el => el.isConnected && el.value === "保留编辑"));
  await edit.getByRole("button", { name: "取消" }).click();
  await withdraw();
  console.log("Revocation and a second notification cannot replace confirmed navigation");

  const startEdit = () => button("编辑待发消息").first().click();
  const delayed = await pending("question");
  await duringQueueResponse(page, "edit", startEdit, async () => {
    await delayed.open();
    await page.locator(".agent-approval:focus").filter({ hasText: delayed.label }).waitFor();
  });
  await page.locator(".queued-row button:enabled").first().waitFor();
  await verify("Late edit response", delayed);

  const obsolete = await pending("question");
  await withdraw();
  await duringQueueResponse(page, "edit", startEdit, async () => {
    await obsolete.open();
    await toast("已处理").waitFor();
  });
  await edit.waitFor();
  assert.equal(await text.inputValue(), "第一条");
  const save = edit.getByRole("button", { name: "保存" });
  await duringQueueResponse(page, "save", () => save.click(), async () => {
    await (await completed(other))();
    await toast("当前操作尚未完成").waitFor();
    assert.ok(await save.isDisabled());
    assert.equal(await selected(), original.id);
    assert.equal(await guard.count(), 0);
  });
  await edit.waitFor({ state: "hidden" });
  assert.deepEqual(writes.splice(0), ["save"]);
  assertState();
  console.log("Expired notice leaves opening editor intact, explicit in-flight save blocks navigation");

  const revoked = await pending("approval");
  await openImage();
  await page.evaluate(() => { window.heldFrames = []; });
  signal("withdraw");
  await until(() => requests().length === 1);
  await holdReconnect();
  await revoked.open();
  await toast("正在连接").waitFor();
  await releaseSnapshot();
  await toast("已处理").waitFor();
  assert.ok(await preview.evaluate(el => el.matches(":modal") && el.contains(document.activeElement)));
  for (const surface of ["image", "queue"]) {
    if (surface === "queue") await openQueue();
    await (await completed(other))();
    await tab(other).waitFor();
    assert.equal(await page.locator(":modal").count(), 0);
    await select(original);
    await tab(session).waitFor();
    assertState();
  }
  console.log("Stale reconnect preserves preview, valid cross-worktree clicks clear both surfaces");

  // Compare manual switching (outside notice routing), local tab retention
  // and navigation that would unmount the browser. Never submit the input.
  const address = page.getByRole("textbox", { name: "网址" });
  await select(first);
  await page.keyboard.press("Control+Shift+b");
  await address.waitFor();
  let exposed = false;
  page.on("request", req => {
    if (req.url().includes("example.invalid") || req.postData()?.includes("example.invalid")) exposed = true;
  });
  for (const path of ["manual", "local", "completion", "question", "revoked", "discard"]) {
    const value = "https://example.invalid/" + randomUUID();
    await address.fill(value);
    const input = await address.elementHandle();
    if (path === "manual") {
      await select(original);
      await tab(session).waitFor();
      await select(first);
    } else if (path === "local") {
      await (await completed(other))();
      await tab(other).waitFor();
      assert.equal(await guard.count(), 0);
      await page.getByRole("tab", { name: "浏览器", exact: true }).click();
    } else {
      const question = path === "question" || path === "revoked";
      const open = question ? (await pending("question")).open : await completed(destination);
      await open();
      await guard.filter({ hasText: "浏览器地址" }).waitFor();
      assert.ok(await input.evaluate(el => el.isConnected));
      if (path === "revoked") {
        signal("withdraw");
        await guard.filter({ hasText: "已处理" }).waitFor();
        assert.equal(await leave.count(), 0);
      }
      if (path === "discard") {
        await leave.click();
        await tab(destination).waitFor();
        await select(first);
      } else await stay.click();
      if (path === "question") {
        signal("withdraw");
        await until(() => requests().length === 1);
      }
    }
    await address.waitFor();
    const retained = await address.inputValue() === value;
    console.log("Address", path, { retained });
    if (path === "discard") assert.ok(!retained);
    else if (path !== "manual") assert.ok(retained && await input.evaluate(el => el.isConnected));
    assert.equal(await selected(), first.id);
    assert.equal(exposed, false);
    assert.equal(await page.locator("webview").count(), 0);
    assert.ok(!await page.evaluate(v => JSON.stringify([localStorage, sessionStorage]).includes(v), value));
    assert.ok(!JSON.stringify(snapshot()).includes(value));
    await address.press("Escape");
  }

  // Coexistence with UX-04 ExternalFileChange: keep its pointerdown backdrop
  // dismissal intact, prevent NoticeConfirmation backdrop clicks/Escape from
  // bleeding through or losing unsaved file edits, and dismiss the diff modal
  // when a validated notification jump completes (including across split panes).
  const coexistPath = "coexist.md";
  const coexistFile = join(first.path, coexistPath);
  writeFileSync(coexistFile, "磁盘初始\n中间行\n结尾行\n");
  const coexistUrl = "https://example.invalid/coexist-" + randomUUID();
  await address.fill(coexistUrl);
  await page.keyboard.press("Control+p");
  await page.getByLabel("搜索内容").fill(coexistPath);
  await page.getByRole("option").filter({ hasText: coexistPath }).first().click();
  const codeEditor = page.locator(".editor-content .cm-content");
  await codeEditor.waitFor();
  await codeEditor.click();
  await page.keyboard.press("Control+a");
  await page.keyboard.insertText("本地未保存修改\n中间行\n结尾行\n");
  const dirtyTab = page.locator(".modified");
  await dirtyTab.waitFor();
  writeFileSync(coexistFile, "磁盘外部修改\n中间行\n磁盘结尾\n");
  const banner = page.locator(".external-change");
  await banner.waitFor();
  await banner.getByRole("button", { name: "对照差异", exact: true }).click();
  const compare = dialog("对照外部更改");
  await compare.waitFor();
  const backdropOf = (locator, point) => locator.evaluate((el, p) => {
    const b = el.getBoundingClientRect();
    const [x, y] = p || [Math.max(4, b.left - 30), b.top + b.height / 2];
    if (document.elementFromPoint(x, y) !== el || !el.matches(":modal") ||
      (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom)) throw new Error("Not on modal backdrop");
    return [x, y];
  }, point);
  const outsideCompare = await backdropOf(compare);
  await page.mouse.move(...outsideCompare);
  await page.mouse.down();
  try { await compare.waitFor({ state: "hidden" }); }
  finally { await page.mouse.up(); }
  await banner.getByRole("button", { name: "对照差异", exact: true }).click();
  await compare.waitFor();
  const keepBtn = compare.getByRole("button", { name: "保留本地编辑", exact: true });
  const reloadBtn = compare.getByRole("button", { name: "放弃编辑并重载", exact: true });
  const reloadPoint = await reloadBtn.evaluate(el => {
    const b = el.getBoundingClientRect();
    return [b.left + b.width / 2, b.top + b.height / 2];
  });
  for (const mode of ["backdrop-over-reload", "backdrop-outside-compare", "escape"]) {
    await keepBtn.focus();
    assert.ok(await keepBtn.evaluate(el => el === document.activeElement));
    await (await completed(destination))();
    await guard.filter({ hasText: "浏览器地址" }).waitFor();
    assert.equal(await page.locator(":modal").count(), 2);
    if (mode === "escape") await page.keyboard.press("Escape");
    else if (mode === "backdrop-over-reload") await page.mouse.click(...await backdropOf(guard, reloadPoint));
    else await page.mouse.click(...await backdropOf(guard, outsideCompare));
    await guard.waitFor({ state: "hidden" });
    assert.equal(await page.locator(":modal").count(), 1);
    assert.ok(await compare.isVisible());
    assert.ok(await keepBtn.evaluate(el => el === document.activeElement));
    await compare.getByLabel("本地编辑").filter({ hasText: "本地未保存修改" }).waitFor();
    assert.equal(await dirtyTab.count(), 1);
  }
  await (await completed(destination))();
  await guard.filter({ hasText: "浏览器地址" }).waitFor();
  await leave.click();
  await tab(destination).waitFor();
  assert.equal(await page.locator(":modal").count(), 0);
  await select(first);
  await codeEditor.getByText("本地未保存修改").waitFor();
  await dirtyTab.waitFor();
  await banner.waitFor();
  await (await completed(other))();
  await tab(other).waitFor();
  await page.keyboard.press("Control+Shift+d");
  await page.locator(".pane").nth(1).waitFor();
  await page.locator(".pane").nth(0).getByRole("tab", { name: coexistPath }).click();
  await page.locator(".pane").nth(0).getByRole("button", { name: "窗格操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "移至另一个窗格" }).click();
  await page.locator(".pane").nth(1).getByRole("tab", { name: coexistPath, selected: true }).waitFor();
  await page.locator(".pane").nth(0).getByRole("tab", { name: other.title, selected: true }).waitFor();
  await banner.getByRole("button", { name: "对照差异", exact: true }).click();
  await compare.waitFor();
  assert.equal(await page.locator(":modal").count(), 1);
  await (await completed(other))();
  await compare.waitFor({ state: "hidden" });
  assert.equal(await page.locator(":modal").count(), 0);
  await page.locator(".pane.focused").getByRole("tab", { name: other.title, selected: true }).waitFor();
  await codeEditor.getByText("本地未保存修改").waitFor();
  await dirtyTab.waitFor();
  await banner.getByRole("button", { name: "从磁盘重载", exact: true }).click();
  await dialog("重新加载文件？").getByRole("button", { name: "重新加载", exact: true }).click();
  await dirtyTab.waitFor({ state: "hidden" });
  await page.locator(".pane").nth(1).getByRole("button", { name: "窗格操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "合并窗格" }).click();
  await page.getByRole("tab", { name: "浏览器", exact: true }).click();
  await address.waitFor();
  assert.equal(exposed, false);
  console.log("ExternalFileChange and NoticeConfirmation coexistence passed");
  assertState();
  signal("finish");
  await until(() => current().status === "idle");
  assert.deepEqual(queue(), rows);
}
