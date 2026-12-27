// Run after npm run build. The profile, project, service and clipboard events
// are private to this check. Only Flow Mock may receive a request.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { MockAgentAdapter } from "../apps/server/dist/adapters/cliAdapters.js";
import { bindTestPort } from "./test-port.mjs";

const root = mkdtempSync(join(tmpdir(), "flow-paste-"));
const project = join(root, "project");
mkdirSync(project);
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(root, "runtime") });
const run = server.executeCommand;
const requests = [], errors = [];
const original = MockAgentAdapter.prototype.runTurn;
MockAgentAdapter.prototype.runTurn = function (req, emit, signal) {
  requests.push(req.prompt);
  return original.call(this, req, emit, signal);
};
const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port };
delete env.ELECTRON_RUN_AS_NODE;
delete env.FLOW_RENDERER_URL;
delete env.FLOW_SMOKE_TEST;
let app, page;
const button = name => page.getByRole("button", { name, exact: true });
const input = () => page.getByRole("textbox", { name: /^(聊天|群聊)输入框$/ });
const press = key => page.keyboard.press(key);
const chips = () => page.locator(".paste-chip");
const count = n => page.waitForFunction(n => document.querySelectorAll(".paste-chip").length === n, n, { polling: 40 });
async function shot(name) {
  if (!process.argv.includes("--screenshots")) return;
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const bounds = await page.locator(".composer").boundingBox();
  const image = await app.evaluate(async ({ BrowserWindow }, box) => {
    const win = BrowserWindow.getAllWindows()[0];
    const rect = Object.fromEntries(Object.entries(box).map(([k, n]) => [k, Math.round(n)]));
    return (await win.webContents.capturePage(rect, { stayHidden: true, stayAwake: true })).toPNG().toString("base64");
  }, bounds);
  mkdirSync("output/playwright", { recursive: true });
  writeFileSync("output/playwright/paste-" + name + ".png", Buffer.from(image, "base64"));
}
const paste = (text, kind = "text") => input().evaluate((field, { text, kind }) => {
  const data = new DataTransfer();
  data.setData("text/plain", text);
  if (kind === "file") data.items.add(new File(["附加内容"], "notes.txt", { type: "text/plain" }));
  if (kind === "error") data.getData = () => { throw new Error("unavailable"); };
  const dispatch = () => !field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  return dispatch() && (kind !== "twice" || dispatch());
}, { text, kind });
async function selectedText() {
  await press("Control+a");
  return input().evaluate(field => {
    const data = new DataTransfer();
    field.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return data.getData("text/plain");
  });
}
async function launch() {
  app = await electron.launch({
    executablePath: electronPath, env, timeout: 20000,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile"),
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
  await input().waitFor();
}

try {
  const { project: repo, mainWorktree } = await run({ type: "project.import", repoPath: project });
  const { session } = await run({
    type: "session.create", worktreeId: mainWorktree.id, providerId: "mock", policy: "plan_readonly", title: "日志测试",
  });
  const { room } = await run({
    type: "team.room.create", projectId: repo.id, worktreeId: mainWorktree.id, name: "日志群聊", topic: "评审",
    moderatorBotId: "bot-coordinator", memberBotIds: ["bot-reviewer", "bot-qa"], deliverableKind: "report",
  });
  let rejectNext = false;
  const create = server.sessions.createSession.bind(server.sessions);
  server.sessions.createSession = request => {
    assert.equal(request.providerId, "mock");
    assert.equal(request.worktreeId, mainWorktree.id);
    return create(request);
  };
  const send = server.sessions.sendMessage.bind(server.sessions);
  server.sessions.sendMessage = (id, ...args) => {
    assert.equal(server.store.getAgentSession(id)?.providerId, "mock");
    assert.equal(server.store.getAgentSession(id)?.worktreeId, mainWorktree.id);
    if (rejectNext) { rejectNext = false; throw new Error("离线测试拒绝发送"); }
    return send(id, ...args);
  };
  const log = Array.from({ length: 30 }, (_, i) => "模拟日志 " + i + " <tag> 处理中").join("\n");
  const line = "单行日志".repeat(300);
  const saved = text => page.waitForFunction(({ id, text }) =>
    JSON.parse(localStorage.getItem("flow.prompt-text.v1") ?? "{}")[id] === text, { id: session.id, text }, { polling: 40 });
  await launch();
  console.log("Checking native paste, selection replacement and duplicate blocks");
  await input().fill("甲替换乙");
  assert.equal(await paste("短句"), false);
  await input().evaluate(el => el.setSelectionRange(1, 3));
  assert(await paste(log.replaceAll("\n", "\r\n")));
  await count(1);
  assert(!(await input().innerText()).includes("模拟日志"));
  await press("Control+z");
  await count(0);
  assert.equal(await selectedText(), "甲替换乙");
  await press("Control+Shift+z");
  await count(1);
  await button("展开粘贴文本 · 30 行").click();
  await page.locator(".paste-content").first().waitFor();
  assert.match(await input().innerText(), /模拟日志 0 <tag>/);
  await shot("expanded");
  await button("收起粘贴文本 · 30 行").click();
  await page.keyboard.insertText("中");
  assert(await paste("间"));
  assert(await paste(log));
  await count(2);
  await chips().first().getByRole("button", { name: /移除/ }).click();
  await count(1);
  assert.equal(await selectedText(), "甲中间" + log + "乙");
  await button("撤销移除").click();
  await count(2);
  await press("Control+y");
  await count(1);
  await press("Control+z");
  await press("Control+Home");
  await paste(line);
  await press("Control+End");
  await paste(line);
  await count(4);
  await press("Backspace");
  await count(3);
  await press("Control+z");
  await count(4);
  const full = line + "甲" + log + "中间" + log + "乙" + line;
  await shot("collapsed");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(800, 600));
  await page.waitForFunction(() => innerWidth <= 801, null, { polling: 40 });
  assert(await page.locator(".paste-editor .cm-scroller").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await shot("narrow");
  assert.equal(await selectedText(), full);
  assert.equal(await input().evaluate(field => {
    const data = new DataTransfer();
    field.dispatchEvent(new ClipboardEvent("cut", { clipboardData: data, bubbles: true, cancelable: true }));
    return data.getData("text/plain");
  }), full);
  await count(0);
  await press("Control+z");
  await count(4);
  await saved(full);
  console.log("Checking real Electron restart, clipboard errors, IME and failed-send recovery");
  await app.close();
  await launch();
  await count(4);
  await input().focus();
  await press("Control+Home");
  assert(await paste("x".repeat(512 * 1024)));
  await page.getByRole("alert").filter({ hasText: "超过" }).waitFor();
  assert(await paste("x", "error"));
  await page.getByRole("alert").filter({ hasText: "无法读取剪贴板" }).waitFor();
  assert(await paste(log, "file"));
  await page.getByTitle("移除附件 notes.txt").waitFor();
  assert.equal(await selectedText(), full);
  await press("Control+End");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "中", selectionStart: 1, selectionEnd: 1 });
  await input().evaluate(el => el.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", code: "Enter", isComposing: true, keyCode: 229, bubbles: true, cancelable: true,
  })));
  await cdp.send("Input.insertText", { text: "中文" });
  await cdp.detach();
  await saved(full + "中文");
  assert.deepEqual(requests, []);
  rejectNext = true;
  await button("发送").click();
  await page.getByText("离线测试拒绝发送").waitFor();
  await button("关闭提示").click();
  await count(4);
  await page.getByTitle("移除附件 notes.txt").waitFor();
  await input().focus();
  await press("Enter");
  await page.locator(".from-agent .message-body").first().waitFor();
  await button("发送").waitFor();
  assert.deepEqual(requests, [full + "中文\n\n附件 notes.txt\n附加内容"]);
  assert.equal(await input().inputValue(), "");
  assert(await input().evaluate(el => document.activeElement === el), "send must return focus to the composer");
  console.log("Checking queue content and final adapter request");
  await run({ type: "session.queue", sessionId: session.id, operation: { action: "add", prompt: "第一条" } });
  await button("继续发送").waitFor();
  await input().fill("排队");
  await paste(log + "\n\n");
  await count(1);
  await button("加入待发队列").click();
  await page.locator(".queued-row").nth(1).waitFor();
  await button("继续发送").click();
  await page.locator(".from-agent .message-body").nth(2).waitFor();
  await button("发送").waitFor();
  assert.deepEqual(requests.slice(1), ["第一条", "排队" + log + "\n\n"]);
  console.log("Checking missing draft content on restart and room send");
  await input().fill("核对");
  await paste(log);
  await saved("核对" + log);
  await page.evaluate(id => {
    const key = "flow.prompt-text.v1";
    const checkpointKey = "flow.draft-checkpoint.v1";
    const data = JSON.parse(localStorage.getItem(key));
    delete data[id];
    const serialized = JSON.stringify(data);
    window.addEventListener("pagehide", () => {
      localStorage.setItem(key, serialized);
      const raw = localStorage.getItem(checkpointKey);
      if (raw) {
        const marker = JSON.parse(raw);
        marker.snapshot.text = serialized;
        localStorage.setItem(checkpointKey, JSON.stringify(marker));
      }
    }, { once: true });
  }, session.id);
  await app.close();
  await launch();
  await page.getByRole("alert").filter({ hasText: "粘贴文本记录已失效" }).waitFor();
  await input().fill("保留正文");
  assert(await button("发送").isDisabled());
  await press("Enter");
  await shot("invalid");
  await button("移除失效记录").click();
  assert.equal(await input().inputValue(), "保留正文");
  assert(await button("发送").isEnabled());
  console.log("Checking a new draft, removal of its only block and a failed storage write");
  await button("新建聊天").click();
  await page.getByText("开始与 Flow Mock 聊天").waitFor();
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "flow.prompt-text.v1") throw new DOMException("Full", "QuotaExceededError");
      return write.call(this, key, value);
    };
    window.addEventListener("test:restore-storage", () => { Storage.prototype.setItem = write; }, { once: true });
  });
  await input().focus();
  assert(await paste(log, "twice"));
  await count(2);
  assert.equal(await selectedText(), log + log);
  await press("Control+z");
  await count(1);
  await page.getByRole("alert").filter({ hasText: "草稿保存失败" }).waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event("test:restore-storage")));
  await button("移除粘贴文本 · 30 行").click();
  await count(0);
  assert(await button("发送").isDisabled());
  await press("Control+z");
  await count(1);
  await page.getByRole("alert").filter({ hasText: "草稿保存失败" }).waitFor({ state: "hidden" });
  await press("Control+Home");
  await press("Delete");
  await count(0);
  await button("撤销移除").click();
  await count(1);
  await press("Control+End");
  await press("Shift+Enter");
  await page.keyboard.type("/pl");
  await page.getByRole("option").filter({ hasText: "/plan" }).waitFor();
  await press("Tab");
  await button("权限 · 只读规划").waitFor();
  await page.keyboard.insertText("继续");
  await press("Enter");
  await page.locator(".from-agent .message-body").waitFor();
  await button("发送").waitFor();
  assert.equal(requests.at(-1), log + "\n继续");
  await page.locator(".bot-main").filter({ hasText: "日志群聊" }).click();
  await button("讨论模式").click();
  await page.getByRole("menuitem", { name: "仅发消息" }).click();
  await input().fill("群聊正文");
  await paste(log);
  await count(1);
  await button("发送到群聊").click();
  await page.locator(".from-user .message-body").waitFor();
  assert.equal(server.store.listTeamRoomMessages(room.id).at(-1).content, "群聊正文" + log);
  assert.equal(requests.length, 4);
  console.log("Checking an unreadable draft snapshot does not get overwritten");
  await page.evaluate(() => {
    window.addEventListener("pagehide", () => localStorage.setItem("flow.prompt-text.v1", "{"), { once: true });
  });
  await app.close();
  await launch();
  await page.getByRole("alert").filter({ hasText: /工作台或草稿读取失败|无法读取草稿/ }).waitFor();
  await input().fill("临时输入");
  await paste(log);
  await count(1);
  assert.equal(await page.evaluate(() => {
    window.dispatchEvent(new Event("pagehide"));
    return localStorage.getItem("flow.prompt-text.v1");
  }), "{");
  assert.deepEqual(errors, []);
  console.log("Pasted text checks passed");
} finally {
  await app?.close();
  MockAgentAdapter.prototype.runTurn = original;
  await server.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
