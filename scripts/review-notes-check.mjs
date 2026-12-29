import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { MockAgentAdapter } from "../apps/server/dist/adapters/cliAdapters.js";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

// Restart both Electron and the runtime against the same disposable profile.
const root = mkdtempSync(join(tmpdir(), "flow-reviews-"));
const errors = [];
let server, app, page, wtId, sessionId;
const button = (name, parent = page) => parent.getByRole("button", { name, exact: true });
const list = () => page.locator(".review-list");
const dialog = () => page.getByRole("dialog");
const field = () => dialog().getByPlaceholder("说明需要修改或确认的内容…");
const composer = () => page.getByRole("textbox", { name: "聊天输入框" });
const notes = async () => (await server.executeCommand({
  type: "review.notes", worktreeId: wtId, operation: { action: "list" },
})).notes;
const status = async (label, count = 2) => {
  const buttons = button(label, list());
  await buttons.nth(count - 1).waitFor();
  assert.equal(await buttons.count(), count);
};
const bring = async () => {
  await button("带入已有聊天", list()).click();
  await page.getByRole("menuitem", { name: "原聊天" }).click();
  await composer().waitFor();
};
// Fault only the disposable renderer's draft store. Never seed or rewrite
// the workbench, drafts, or checkpoints outside the real UI.
function failDraftStorage(read) {
  const get = Storage.prototype.getItem;
  const set = Storage.prototype.setItem;
  Storage.prototype.getItem = function (key) {
    if (read && key === "flow.prompt-text.v1") {
      window.draftReadFailed = true;
      throw new DOMException("offline", "SecurityError");
    }
    return get.call(this, key);
  };
  Storage.prototype.setItem = function (key, value) {
    if (key === "flow.prompt-text.v1") {
      window.draftWriteFailed = true;
      throw new DOMException("full", "QuotaExceededError");
    }
    return set.call(this, key, value);
  };
  window.restoreDraftStorage = () => {
    Storage.prototype.getItem = get;
    Storage.prototype.setItem = set;
  };
}
async function start({ initial = false, failRead = false } = {}) {
  await app?.close();
  await server?.close();
  const reservation = createServer();
  const port = await bindTestPort(reservation);
  await new Promise(resolve => reservation.close(resolve));
  server = await createFlowServer({ port, dataDir: join(root, "runtime") });
  const create = server.sessions.createSession.bind(server.sessions);
  server.sessions.createSession = req => {
    assert.equal(req.providerId, "mock");
    return create(req);
  };
  if (initial) {
    await server.executeCommand({ type: "agents.update", change: { kind: "defaults", patch: { preferred: "mock" } } });
    for (const name of ["甲", "乙"]) {
      const repoPath = join(root, name);
      mkdirSync(repoPath);
      const git = (...args) => execFileSync("git", args, { cwd: repoPath, windowsHide: true, stdio: "pipe" });
      git("init", "-b", "main");
      writeFileSync(join(repoPath, "queue.ts"), "function next() {\n  return last;\n}\n");
      git("add", ".");
      git("-c", "commit.gpgSign=false", "-c", "user.name=Fixture", "-c", "user.email=test@flow.local", "commit", "-m", "base");
      writeFileSync(join(repoPath, "queue.ts"), "function next() {\n  return first;\n}\n");
      const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath });
      await server.executeCommand({ type: "worktree.update", worktreeId: mainWorktree.id, name: name + "工作区" });
      if (name === "甲") wtId = mainWorktree.id;
    }
    sessionId = (await server.executeCommand({
      type: "session.create", worktreeId: wtId, title: "原聊天", providerId: "mock", surface: "chat",
    })).session.id;
  }
  if (failRead) server.store.db.exec("ALTER TABLE review_notes RENAME TO unavailable_reviews");
  const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, env, args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile"),
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
  });
  page = await app.firstWindow();
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(9000);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1460, 920));
  await page.locator(".wt-top[aria-current=page]").filter({ hasText: "甲工作区" }).waitFor();
}
async function openDiff() {
  if (!await page.locator(".inspector").count()) await page.keyboard.press("Control+Shift+g");
  await page.locator(".change-list button").filter({ hasText: "queue.ts" }).dblclick();
  await button("并排对照").click();
}

const realTurn = MockAgentAdapter.prototype.runTurn;
try {
  console.log("Checking worktree ownership, write failure and restart before drafting");
  await start({ initial: true });
  await openDiff();
  await button("评审修改前第 2 行").click();
  await field().fill("确认旧顺序");
  server.store.db.exec("PRAGMA query_only = ON");
  await button("添加意见", dialog()).click();
  await dialog().getByRole("alert").filter({ hasText: "未能保存评审意见" }).waitFor();
  assert.equal(await field().inputValue(), "确认旧顺序");
  assert.deepEqual(await notes(), []);
  server.store.db.exec("PRAGMA query_only = OFF");
  await button("添加意见", dialog()).click();
  await list().getByText("确认旧顺序").waitFor();
  await button("评审修改后第 2 行").click();
  await field().fill("验证新顺序");
  await button("添加意见", dialog()).click();
  await status("带入草稿");
  const saved = await notes();
  assert.deepEqual(saved.map(n => [n.wtId, n.path, n.side, n.from, n.to, n.excerpt, n.text]), [
    [wtId, "queue.ts", "before", 2, 2, "  return last;", "确认旧顺序"],
    [wtId, "queue.ts", "after", 2, 2, "  return first;", "验证新顺序"],
  ]);
  await page.locator(".wt-top").filter({ hasText: "乙工作区" }).click();
  await openDiff();
  assert.equal(await list().count(), 0);
  await button("评审修改前第 2 行").click();
  await field().fill("乙工作区的意见");
  await button("添加意见", dialog()).click();
  await status("带入草稿", 1);
  await page.locator(".wt-top").filter({ hasText: "甲工作区" }).click();
  await status("带入草稿");
  await start({ failRead: true });
  await list().getByText("无法读取评审意见").waitFor();
  server.store.db.exec("ALTER TABLE unavailable_reviews RENAME TO review_notes");
  await button("重试", list()).click();
  await status("带入草稿");
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.deepEqual(await notes(), saved);
  await button("编辑评审意见", list()).first().click();
  assert.equal(await dialog().locator(".review-code").textContent(), saved[0].excerpt);
  await button("取消", dialog()).click();
  console.log("Checking explicit recovery, text-only drafts and repeated actions");
  await page.getByRole("tab", { name: "原聊天" }).click();
  await composer().fill("保留原有输入");
  await page.getByLabel("选择附件").setInputFiles({ name: "原附件.txt", mimeType: "text/plain", buffer: Buffer.from("保留附件") });
  await page.getByTitle("移除附件 原附件.txt").waitFor();
  await bring();
  const text = await composer().inputValue();
  assert.match(text, /^保留原有输入.*确认旧顺序.*验证新顺序/s);
  assert.doesNotMatch(text, /乙工作区/);
  await bring();
  assert.equal(await composer().inputValue(), text);
  assert.equal(await page.locator(".attachment-list .attachment").count(), 3);
  const edited = text.replace("确认旧顺序", "草稿中的修改");
  await composer().fill(edited);
  await status("草稿已改", 1);
  await bring();
  assert.equal(await composer().inputValue(), edited);
  await composer().fill(text);
  await status("已带入");
  await page.waitForFunction(() => localStorage.getItem("flow.prompt-text.v1")?.includes("确认旧顺序"));
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /return last|return first|保留附件/);
  console.log("Checking that draft storage faults cannot lose or acknowledge independent notes");
  const settled = () => page.waitForFunction(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  const resumePaint = () => app.evaluate(async ({ BrowserWindow }) => {
    await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
  });
  const ensureInspector = async () => {
    if (!await page.locator(".inspector").count()) await page.keyboard.press("Control+Shift+g");
  };
  await page.evaluate(failDraftStorage, false);
  await composer().fill(text + "\n临时编辑");
  await page.waitForFunction(() => window.draftWriteFailed);
  assert.equal(await composer().inputValue(), text + "\n临时编辑");
  assert.deepEqual(await notes(), saved);
  await page.addInitScript(failDraftStorage, true);
  await page.reload();
  await page.waitForFunction(() => window.draftReadFailed);
  // A hidden Electron window stops producing frames after a full reload.
  // Resume painting for Playwright's normal visibility and stability checks.
  await resumePaint();
  await page.getByRole("alert").filter({ hasText: "工作台或草稿读取失败" }).waitFor();
  await ensureInspector();
  await status("带入草稿");
  await bring();
  assert.ok(await button("发送").isDisabled());
  const temporary = await composer().inputValue();
  await bring();
  assert.equal(await composer().inputValue(), temporary);
  assert.equal(await page.locator(".attachment-list .attachment").count(), 2);
  assert.equal(server.sessions.listMessages(sessionId).length, 0);
  assert.deepEqual(await notes(), saved);
  await start();
  await status("补回原文");
  assert.deepEqual(await notes(), saved);
  assert.equal(await page.locator(".attachment-list .attachment").count(), 0);
  await button("补回原文", list()).first().click();
  await button("恢复草稿", list()).click();
  await status("已带入");
  assert.equal(await composer().inputValue(), text);
  assert.equal(await page.locator(".attachment-list .attachment").count(), 2);
  await settled();
  console.log("Checking recovery tab, partial attachment write failure and attachment opt-out");
  await page.addInitScript(failDraftStorage, true);
  await page.reload();
  await page.waitForFunction(() => window.draftReadFailed);
  await resumePaint();
  await ensureInspector();
  await status("带入草稿");
  await bring();
  assert.ok(await button("发送").isDisabled());
  await page.evaluate(() => window.restoreDraftStorage());
  await button("重试读取").click();
  await page.getByRole("tab", { name: "已恢复的草稿" }).waitFor();
  await status("已带入");
  await page.getByRole("tab", { name: "已恢复的草稿" }).click();
  assert.equal(await composer().inputValue(), text);
  await composer().fill("");
  await page.keyboard.press("Control+w");
  await page.getByRole("tab", { name: "原聊天" }).click();
  await composer().fill("");
  for (const part of ["前", "后"]) await page.getByTitle("移除附件 queue.ts:2（修改" + part + "）").click();
  await status("带入草稿");
  await settled();
  await page.keyboard.press("Control+,");
  await button("聊天与输入").click();
  await page.getByRole("switch", { name: "同时保留草稿附件" }).click();
  await button("关闭设置").click();
  await settled();
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args);
      if (args[0]?.name === "queue.ts:2（修改前）") this.transaction.abort();
      return request;
    };
  });
  await bring();
  await page.getByText("未保存", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true }))), false);
  assert.deepEqual(await notes(), saved);
  await start();
  await page.locator(".attachment strong").filter({ hasText: "恢复中" }).first().waitFor({ state: "hidden" });
  await page.getByText("缺失", { exact: true }).waitFor();
  assert.ok(await button("发送").isDisabled());
  await status("补回原文", 1);
  await status("确认带入", 1);
  await button("恢复草稿", list()).click();
  await status("已带入");
  assert.equal(await page.locator(".attachment-list .attachment").count(), 2);
  assert.equal(await page.getByText("缺失", { exact: true }).count(), 0);
  assert.ok(await button("发送").isEnabled());
  await settled();
  await page.keyboard.press("Control+,");
  await button("聊天与输入").click();
  await page.getByRole("switch", { name: "同时保留草稿附件" }).click();
  await button("关闭设置").click();
  await settled();
  await start();
  await status("补回原文");
  assert.equal(await page.locator(".attachment-list .attachment").count(), 0);
  await button("恢复草稿", list()).click();
  await status("已带入");
  assert.equal(await page.locator(".attachment-list .attachment").count(), 2);
  await composer().fill("");
  await status("补回意见");
  for (const part of ["前", "后"]) await page.getByTitle("移除附件 queue.ts:2（修改" + part + "）").click();
  await status("带入草稿");
  await button("带入新聊天", list()).click();
  await status("已带入");
  await page.keyboard.press("Control+w");
  await button("恢复草稿", list()).click();
  assert.match(await composer().inputValue(), /确认旧顺序.*验证新顺序/s);
  assert.equal(await page.locator(".attachment-list .attachment").count(), 2);
  assert.equal(server.sessions.listMessages(sessionId).length, 0);
  await page.keyboard.press("Control+,");
  await button("聊天与输入").click();
  await page.getByRole("switch", { name: "在本机保留未发送的文字草稿" }).click();
  await button("关闭设置").click();
  await start();
  await status("带入草稿");
  assert.deepEqual(await notes(), saved);
  assert.equal(await composer().inputValue(), "");
  console.log("Checking offline send, cancellation, restart in queue and successful delivery");
  await bring();
  const send = server.sessions.sendMessage.bind(server.sessions);
  server.sessions.sendMessage = async () => { throw new Error("离线投递失败"); };
  await button("发送").click();
  await page.getByText("离线投递失败").waitFor();
  server.sessions.sendMessage = send;
  assert.match(await composer().inputValue(), /确认旧顺序/);
  await status("已带入");
  MockAgentAdapter.prototype.runTurn = async () => { throw new Error("offline"); };
  await button("发送").click();
  await status("发送失败");
  MockAgentAdapter.prototype.runTurn = (_req, _emit, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("stop")), { once: true });
  });
  await composer().fill("先处理这一条");
  await button("发送").click();
  await button("停止 (Esc)").waitFor();
  await bring();
  await button("加入待发队列").click();
  await status("已排队");
  await button("停止 (Esc)").click();
  await button("继续发送").waitFor();
  await start();
  await status("已排队");
  await button("移除待发消息").click();
  await status("带入草稿");
  await bring();
  await button("发送").click();
  await status("发送中");
  await button("停止 (Esc)").click();
  await status("已停止");
  MockAgentAdapter.prototype.runTurn = realTurn;
  await bring();
  await button("发送").click();
  await list().waitFor({ state: "detached" });
  const final = server.sessions.listMessages(sessionId);
  assert.equal(final.at(-1).status, "completed");
  assert.match(final.at(-2).content, /确认旧顺序.*验证新顺序.*return last;.*return first;/s);
  assert.deepEqual(await notes(), []);
  await start();
  assert.deepEqual(await notes(), []);
  await page.locator(".wt-top").filter({ hasText: "乙工作区" }).click();
  await list().getByText("乙工作区的意见").click();
  await page.locator(".patch-comment").filter({ hasText: "乙工作区的意见" }).waitFor();
  await button("带入新聊天", list()).click();
  await status("已带入", 1);
  await button("发送").click();
  await list().waitFor({ state: "detached" });
  const other = server.store.getSnapshot().agentSessions.find(chat => chat.worktreeId !== wtId);
  const messages = server.sessions.listMessages(other.id);
  assert.equal(messages.at(-1).status, "completed");
  assert.match(messages.at(-2).content, /乙工作区的意见.*return last;/s);
  assert.doesNotMatch(messages.at(-2).content, /确认旧顺序|验证新顺序/);
  assert.deepEqual(errors, []);
} finally {
  MockAgentAdapter.prototype.runTurn = realTurn;
  await app?.close();
  await server?.close();
  // Let outstanding Git diff reads release their working directories on Windows.
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 });
}
console.log("Flow offline review recovery checks passed");
