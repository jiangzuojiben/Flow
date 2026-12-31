// Run after npm run build. Intercept native banners and window activation,
// using offline agents with the real renderer, preload, IPC, WebSocket and SQLite.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";
import { checkNotificationEdits } from "./fixtures/notification-edits.mjs";
import { checkNotificationModals } from "./fixtures/notification-modals.mjs";

const root = mkdtempSync(join(tmpdir(), "flow-notifications-"));
process.env.CODEX_HOME = join(root, "codex");
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(root, "runtime") });
let app;
try {
  const command = server.executeCommand;
  const project = async name => {
    const repoPath = join(root, name);
    mkdirSync(repoPath);
    return (await command({ type: "project.import", repoPath })).mainWorktree;
  };
  const first = await project("First");
  const original = await project("Original");
  const { session } = await command({
    type: "session.create", worktreeId: original.id, providerId: "mock", surface: "chat", title: "后台会话",
  });
  const snapshot = server.store.getSnapshot.bind(server.store);
  let agentApprovals = [];
  // Fake only the live agent requests. Agent setting saves and the snapshots
  // they publish must come from the isolated runtime.
  server.store.getSnapshot = () => ({ ...snapshot(), agentApprovals });
  const update = type => server.store.updateAgentSession(session.id, {}, type);
  const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile"),
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
    env, timeout: 30000,
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
  page.setDefaultTimeout(10000);
  const titles = () => app.evaluate(() => globalThis.fixture.alerts.map(a => a.title));
  const click = index => app.evaluate((_, i) => globalThis.fixture.alerts[i].emit("click"), index);
  const expectTitles = async expected => {
    const end = Date.now() + 8000;
    while ((await titles()).length < expected.length && Date.now() < end) await pause(40);
    assert.deepEqual(await titles(), expected);
  };
  const button = name => page.getByRole("button", { name, exact: true });
  const toggle = name => page.getByRole("switch", { name, exact: true });
  const settings = async () => {
    await button("Flow 设置").click();
    await page.getByLabel("搜索设置").fill("通知");
    await button("系统通知").click();
  };
  const selected = () => page.evaluate(() => localStorage.getItem("flow.selected"));
  await page.locator(".workspace .status-bar[data-connected=true]").waitFor();
  await page.waitForFunction(id => localStorage.getItem("flow.selected") === id, first.id);
  await app.evaluate(async ({ BrowserWindow }) => {
    await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
  });
  await settings();
  assert.equal(await toggle("窗口聚焦时静音").isChecked(), true);
  assert.equal(await toggle("任务完成").isChecked(), false);
  assert.equal(await toggle("需要输入").isChecked(), false);
  await toggle("需要输入").click();
  await button("关闭设置").click();
  await page.getByRole("dialog", { name: "设置", exact: true }).waitFor({ state: "hidden" });
  // Older profiles omit new defaults. Preserve the user's explicit opt-in.
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("flow.workbench.v1"));
    delete saved.state.prefs.notifyCompletion;
    delete saved.state.prefs.muteFocused;
    localStorage.setItem("flow.workbench.v1", JSON.stringify(saved));
  });

  await page.addInitScript(() => {
    window.repeatKeys = [];
    window.addEventListener("keydown", e => {
      if (e.repeat && (e.key === "Enter" || e.key === "Escape")) window.repeatKeys.push(e.key);
    }, true);
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        window.socket = this;
        // Let the edit tests hold the real reconnect snapshot until the user
        // has changed forms. No timers or production-only test switches.
        this.addEventListener("message", event => {
          if (!window.heldFrames || this !== window.socket) return;
          event.stopImmediatePropagation();
          window.heldFrames.push(event.data);
        });
      }
    };
  });
  await page.reload();
  await page.locator(".workspace .status-bar[data-connected=true]").waitFor();
  await page.getByRole("textbox", { name: "聊天输入框" }).waitFor();
  await app.evaluate(async ({ BrowserWindow, Notification }) => {
    const win = BrowserWindow.getAllWindows()[0];
    await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    const fixture = globalThis.fixture = { alerts: [], calls: [], minimized: false };
    Notification.isSupported = () => true;
    Notification.prototype.show = function () {
      if (fixture.throwNext) {
        fixture.throwNext = false;
        throw new Error("private diagnostic");
      }
      fixture.alerts.push(this);
    };
    win.isFocused = () => true;
    win.isMinimized = () => fixture.minimized;
    for (const name of ["show", "focus", "restore"]) win[name] = () => fixture.calls.push(name);
  });
  await settings();
  assert.equal(await toggle("需要输入").isChecked(), true);
  assert.equal(await toggle("任务完成").isChecked(), false);
  assert.equal(await toggle("窗口聚焦时静音").isChecked(), true);
  const request = { sessionId: session.id, id: "old", title: "第一项审批", options: [] };
  agentApprovals = [request];
  update();
  await page.locator(".status-item").filter({ hasText: "1 项待审批" }).waitFor();
  await expectTitles([]);
  await app.evaluate(() => { globalThis.fixture.minimized = true; });
  agentApprovals.push({ ...request, id: "question", questions: [
    { header: "问题", question: "第二项提问", multiple: false, options: [] },
  ] });
  update();
  const alerts = ["Flow · 智能体正在等待回答"];
  await expectTitles(alerts);
  await page.evaluate(() => window.socket.close());
  await page.locator(".status-bar[data-connected=false]").waitFor();
  await page.locator(".status-bar[data-connected=true]").waitFor();
  update("session.turn.completed");
  await click(0);
  await page.locator(".agent-questions:focus").filter({ hasText: "第二项提问" }).waitFor();
  assert.equal(await selected(), original.id);
  assert.deepEqual(await app.evaluate(() => globalThis.fixture.calls), ["restore", "show", "focus"]);
  await expectTitles(alerts);

  await settings();
  await toggle("任务完成").click();
  await toggle("窗口聚焦时静音").click();
  await app.evaluate(() => { globalThis.fixture.minimized = false; });
  agentApprovals = [request, { ...request, id: "withdrawn" }];
  update();
  alerts.push("Flow · 智能体需要审批");
  await expectTitles(alerts);
  await page.evaluate(() => window.socket.close());
  await page.locator(".status-bar[data-connected=false]").waitFor();
  agentApprovals = [request];
  await click(1);
  await page.locator(".status-bar[data-connected=true]").waitFor();
  await page.locator(".toast").filter({ hasText: "已处理" }).waitFor();
  await toggle("需要输入").waitFor();
  update("session.turn.completed");
  alerts.push("Flow · 智能体任务完成");
  await expectTitles(alerts);
  await click(2);
  await page.getByRole("tab", { name: "后台会话", selected: true }).waitFor();
  await page.getByRole("button", { name: /^活动 · .*项待回应/ }).click();
  await button("未读与待办").click();
  server.store.insertDecisionGate({
    id: "gate", projectId: original.projectId, sourceType: "session", sourceId: session.id,
    title: "待决目标", question: "确认范围", options: [], status: "needs_you", createdAt: new Date().toISOString(),
  });
  alerts.push("Flow · 有事项需要你决定");
  await expectTitles(alerts);
  await click(3);
  const gate = page.getByRole("region", { name: "待决目标", exact: true });
  await gate.waitFor();
  await gate.and(page.locator(":focus")).waitFor();
  assert.equal(server.store.getSnapshot().decisionGates.find(g => g.id === "gate").status, "needs_you");
  const { room } = await command({
    type: "team.room.create", projectId: first.projectId, worktreeId: first.id, name: "跨区群聊",
    topic: "离线讨论", moderatorBotId: "bot-coordinator", memberBotIds: ["bot-architect"], deliverableKind: "plan",
  });
  server.store.updateTeamRoom(room.id, { status: "converged" }, "team.room.converged");
  alerts.push("Flow · 群聊讨论完成");
  await expectTitles(alerts);
  await click(4);
  await page.getByRole("tab", { name: "跨区群聊", selected: true }).waitFor();
  assert.equal(await selected(), first.id);
  await checkNotificationEdits({ page, server, first, session, click, titles, expectTitles, selected,
    setRequests: requests => { agentApprovals = requests; update(); },
  });
  server.store.getSnapshot = snapshot;
  // A native error can arrive after the IPC call already succeeded. Neither
  // the platform diagnostic nor a second failure should reach the user.
  const warn = page.locator(".toast").filter({ hasText: "无法发送系统通知" });
  const deliver = async () => {
    const before = await titles();
    update("session.turn.completed");
    await expectTitles([...before, "Flow · 智能体任务完成"]);
    return before.length;
  };
  const emit = (index, event) => app.evaluate((_, { index, event }) =>
    globalThis.fixture.alerts[index].emit(event, {}, "private diagnostic"), { index, event });
  const closed = await deliver();
  await emit(closed, "close");
  const failed = await deliver();
  assert.equal(await warn.count(), 0);
  await emit(failed, "failed");
  await warn.waitFor();
  assert.equal(await warn.locator("span").textContent(), "无法发送系统通知，请检查系统通知设置。");
  await button("关闭提示").click();
  await emit(failed, "failed");
  await emit(await deliver(), "failed");
  await app.evaluate(() => { globalThis.fixture.throwNext = true; });
  const beforeThrow = await titles();
  update("session.turn.completed");
  await click(await deliver());
  await page.getByRole("tab", { name: session.title, selected: true }).waitFor();
  assert.equal(await app.evaluate(() => globalThis.fixture.throwNext), false);
  assert.equal((await titles()).length, beforeThrow.length + 1);
  assert.equal(await warn.count(), 0);
  console.log("Async failure feedback, normal close, error deduplication and subsequent delivery passed");
  await checkNotificationModals({ root, page, server, first, original, destination: session, click, titles, expectTitles, selected });
  // A fresh renderer should also warn if a synchronous error happens first.
  await page.reload();
  await page.locator(".workspace .status-bar[data-connected=true]").waitFor();
  await page.getByRole("textbox", { name: "网址" }).waitFor();
  await app.evaluate(() => { globalThis.fixture.throwNext = true; });
  update("session.turn.completed");
  await warn.waitFor();
  assert.equal(await warn.locator("span").textContent(), "无法发送系统通知，请检查系统通知设置。");
  assert.deepEqual(errors, []);
  console.log("Notification settings, focus, reconnect, routing and withdrawal passed");
} finally {
  await app?.close();
  await server.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 });
}
