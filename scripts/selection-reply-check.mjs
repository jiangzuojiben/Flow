// Run after npm run build. Only the temporary Flow Mock session can send a turn.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

const root = mkdtempSync(join(tmpdir(), "flow-selection-"));
const project = join(root, "project");
mkdirSync(project);
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(root, "runtime") });
let app;
try {
  const { settings, approvals } = server.sessions.adapters;
  server.store.setAgentStateProvider(() => ({
    installedAgents: settings.agents.filter(a => a.providerId === "mock"),
    agentSettings: settings.settings, agentApprovals: approvals.list(),
  }));
  const run = server.executeCommand;
  const { mainWorktree, project: repo } = await run({ type: "project.import", repoPath: project });
  const { session } = await run({
    type: "session.create", worktreeId: mainWorktree.id, providerId: "mock", policy: "plan_readonly", title: "选区测试",
  });
  const send = server.sessions.sendMessage.bind(server.sessions);
  server.sessions.sendMessage = (id, ...args) => {
    assert.equal(id, session.id);
    assert.equal(server.store.getAgentSession(id)?.providerId, "mock");
    return send(id, ...args);
  };
  const createdAt = new Date().toISOString();
  server.store.insertSessionMessage({
    id: "answer", sessionId: session.id, role: "assistant", status: "completed", source: "chat", toolEvents: [],
    content: "前文 **只选这段** 后文 · 样本18", createdAt,
  });
  const { room } = await run({
    type: "team.room.create", projectId: repo.id, worktreeId: mainWorktree.id, name: "选区群聊", topic: "评审",
    moderatorBotId: "bot-coordinator", memberBotIds: ["bot-reviewer", "bot-qa"], deliverableKind: "report",
  });
  server.store.insertTeamRoomMessage({
    id: "room-answer", roomId: room.id, round: 1, senderType: "bot", senderBotId: "bot-reviewer",
    senderName: "当时的名字", content: "请 **先让 @qa 检查** 再继续", mentionedBotIds: [], createdAt,
  });
  const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, env, timeout: 20000,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile"),
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
  });
  const page = await app.firstWindow();
  // Leave space for the queue and response so the timeline doesn't move
  // under the pointer between measuring a range and releasing the drag.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1460, 1080));
  page.setDefaultTimeout(8500);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const button = name => page.getByRole("button", { name, exact: true });
  const select = async (message, text) => {
    const part = page.locator(`[data-message="${message}"] .message-body strong`);
    await part.scrollIntoViewIfNeeded();
    const { x, y, width, height } = await part.boundingBox();
    await page.mouse.move(x + 1, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width - 1, y + height / 2, { steps: 3 });
    await page.mouse.up();
    assert.equal(await page.evaluate(() => getSelection().toString()), text);
    await button("引用").click();
    await page.locator(".quote-preview").getByText(text, { exact: true }).waitFor();
  };
  const inputs = page.getByLabel("聊天输入框", { exact: true });
  const input = inputs.first();
  const preview = page.locator(".quote-preview");
  await input.fill("已有草稿");
  await page.getByLabel("选择附件").setInputFiles({ name: "memo.txt", mimeType: "text/plain", buffer: Buffer.from("memo") });
  const attachment = page.getByTitle("移除附件 memo.txt");
  await attachment.waitFor();
  await input.press("Control+Shift+d");
  const right = inputs.nth(1);
  await right.fill("另一个窗格");
  await select("answer", "只选这段");
  assert.equal(await right.inputValue(), "另一个窗格");
  assert.equal(await preview.locator("strong").innerText(), "引用 Flow Mock");
  assert.equal(await input.inputValue(), "已有草稿");
  assert(await input.evaluate(el => el === document.activeElement));
  await page.keyboard.insertText("继续写");
  await button("定位原文").click();
  await page.locator('.pane.focused [data-message="answer"].found').waitFor();
  assert.equal(await page.getByPlaceholder("在聊天中查找").inputValue(), "只选这段");
  await button("关闭查找").click();
  assert.equal(await right.inputValue(), "另一个窗格");
  await button("取消引用").click();
  assert.equal(await input.inputValue(), "已有草稿继续写");
  assert(await attachment.isVisible());
  assert.equal(await preview.count(), 0);
  await right.press("Control+w");
  await right.waitFor({ state: "hidden" });
  const anchor = page.locator('[data-message="answer"] .message-body strong');
  const sideQuestion = async (shortcut = "Control+e") => {
    await anchor.selectText();
    await button("只读追问").waitFor();
    await page.keyboard.press(shortcut);
    const question = page.getByLabel("只读追问", { exact: true });
    await question.fill("为什么？");
    await question.press("Enter");
    await page.locator(".side-author").first().waitFor();
    return question;
  };
  const side = await sideQuestion();
  assert.equal(await page.getByLabel("追问范围").inputValue(), "excerpt");
  assert.doesNotMatch(await page.locator(".side-thread").innerText(), /样本18|已有草稿/);
  const model = page.getByLabel("只读追问模型", { exact: true });
  await model.fill("temporary-model");
  await side.fill("继续解释");
  await page.locator(".pane-actions").getByRole("button", { name: "新建聊天", exact: true }).click();
  await side.waitFor({ state: "hidden" });
  assert.equal(await button("恢复只读追问").count(), 0);
  await page.getByRole("tab", { name: "选区测试", exact: true }).click();
  await button("恢复只读追问").click();
  assert.equal(await side.inputValue(), "继续解释");
  assert.equal(await model.inputValue(), "temporary-model");
  assert.equal(await page.locator(".side-author").count(), 1);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])), /继续解释|为什么？/);
  await side.press("Enter");
  await page.locator(".side-author").nth(1).waitFor();
  assert.match(await page.locator(".side-author").nth(1).innerText(), /temporary-model/);
  assert.doesNotMatch(await page.locator(".side-thread").innerText(), /样本18|已有草稿/);
  assert.equal(server.store.listSessionMessages(session.id).length, 1);
  await button("引用最新回答").click();
  await preview.getByText(/引用 只读追问/).waitFor();
  await button("恢复只读追问").click();
  await button("丢弃追问").click();
  assert.equal(await button("恢复只读追问").count(), 0);
  await anchor.selectText();
  await button("引用").waitFor();
  await page.keyboard.press("Control+l");
  await preview.nth(1).waitFor();
  await button("取消引用").first().click();
  assert.equal(await preview.locator("strong").innerText(), "引用 Flow Mock");
  await button("取消引用").click();
  assert.equal(await input.inputValue(), "已有草稿继续写");
  await select("answer", "只选这段");
  await input.press("Enter");
  const sent = page.locator(".from-user .message-body");
  const sentText = sent.locator(".user-message-text");
  assert.equal(await sentText.innerText(), "> 引用 Flow Mock\n> 只选这段\n\n已有草稿继续写");
  assert.equal(await sent.locator(".attachment-card-name").innerText(), "memo.txt");
  assert.equal(server.store.listSessionMessages(session.id).find(m => m.role === "user").content,
    "> 引用 Flow Mock\n> 只选这段\n\n已有草稿继续写\n\n附件 memo.txt\nmemo");
  assert.equal(await preview.count(), 0);
  await button("发送").waitFor();
  await sentText.selectText();
  await button("引用").waitFor();
  await sent.evaluate(el => {
    const start = document.querySelector('[data-message="answer"] strong');
    getSelection().setBaseAndExtent(start, 0, el, el.childNodes.length);
  });
  await button("引用").waitFor({ state: "hidden" });
  await input.click();
  await run({ type: "session.queue", sessionId: session.id, operation: { action: "add", prompt: "暂停队列" } });
  await button("继续发送").waitFor();
  await select("answer", "只选这段");
  await input.fill("下一轮");
  await button("加入待发队列").click();
  await page.locator(".queued-row").filter({ hasText: "下一轮" }).waitFor();
  assert.equal(server.store.getSnapshot().agentSessions[0].queue.items.at(-1).preview, "> 引用 Flow Mock\n> 只选这段\n\n下一轮");
  assert.equal(await preview.count(), 0);
  await page.keyboard.press("Control+,");
  await button("聊天与输入").click();
  await page.getByLabel("只读追问智能体", { exact: true }).selectOption("mock");
  assert.equal(await model.inputValue(), "");
  await model.fill("saved-model");
  await button("键盘快捷键").click();
  await button("录制「只读追问」的快捷键").click();
  await page.keyboard.press("Alt+e");
  await button("关闭设置").click();
  await sideQuestion("Alt+e");
  assert.equal(await model.inputValue(), "saved-model");
  await button("升级为新聊天").click();
  await sent.filter({ hasText: "为什么？" }).waitFor();
  assert.equal(server.store.getSnapshot().agentSessions.length, 2);
  assert.equal(server.store.getSnapshot().agentSessions.find(s => s.id !== session.id).model, "saved-model");
  assert.doesNotMatch(await page.locator(".timeline").innerText(), /样本18|已有草稿/);
  assert.equal(server.store.listSessionMessages(session.id).length, 3);
  await page.locator(".bot-main").filter({ hasText: "选区群聊" }).click();
  await button("讨论模式").click();
  await page.getByRole("menuitem", { name: "仅发消息" }).click();
  const roomInput = page.getByLabel("群聊输入框", { exact: true });
  await roomInput.fill("先看这里");
  await select("room-answer", "先让 @qa 检查");
  assert.equal(await preview.locator("strong").innerText(), "引用 当时的名字");
  await button("取消引用").click();
  assert.equal(await roomInput.inputValue(), "先看这里");
  await select("room-answer", "先让 @qa 检查");
  await roomInput.fill("@reviewer 请确认");
  await button("发送到群聊").click();
  assert.equal(await sent.innerText(), "> 引用 当时的名字\n> 先让 @qa 检查\n\n@reviewer 请确认");
  assert.deepEqual(server.store.listTeamRoomMessages(room.id).at(-1).mentionedBotIds, ["bot-reviewer"]);
  assert.equal(await preview.count(), 0);
  await page.getByRole("tab", { name: "选区测试", exact: true }).click();
  await input.fill("保留原草稿");
  await anchor.selectText();
  await button("交接选段").click();
  const dialog = page.getByRole("dialog", { name: "交接给智能体" });
  await dialog.getByRole("group", { name: "新建智能体聊天" }).getByRole("checkbox", { name: "Flow Mock" }).check();
  await dialog.getByLabel("与来源并排打开").check();
  await dialog.getByLabel("补充交接要求").fill("验收时检查边界");
  await button("写入草稿").click();
  const review = page.locator(".pane.focused").getByLabel("聊天输入框", { exact: true });
  await button("定位原文").waitFor();
  const prepared = await review.inputValue();
  assert.match(prepared, /> 只选这段\n\n验收时检查边界$/);
  assert.doesNotMatch(prepared, /样本18|保留原草稿/);
  assert(!prepared.includes(session.id) && !prepared.includes(mainWorktree.id));
  await review.fill(prepared + "，列出反例");
  await button("定位原文").click();
  await page.locator('.pane.focused [data-message="answer"].found').waitFor();
  assert.equal(await review.inputValue(), "保留原草稿");
  await button("返回评审草稿").click();
  await page.locator(".pane.focused .draft-source").waitFor();
  assert.equal(await review.inputValue(), prepared + "，列出反例");
  assert.equal(server.store.getSnapshot().agentSessions.length, 2);
  assert.equal(server.store.listSessionMessages(session.id).length, 3);
  assert.deepEqual(errors, []);
  console.log("Selection reply checks passed");
} finally {
  await app?.close();
  await server.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
