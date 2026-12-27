// Run after npm run build. Use private Electron profiles and offline fixtures only.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { isolateCli } from "./fixtures/isolatedCli.mjs";
import { bindTestPort } from "./test-port.mjs";

const root = mkdtempSync(join(tmpdir(), "flow-fork-ui-"));
const profile = join(root, "profile"), dataDir = join(root, "runtime"), project = join(root, "project");
mkdirSync(project);
isolateCli(root, { CODEX_HOME: join(root, "codex"), FLOW_E2E: "1" });
const errors = [];
let app, server, page;
const button = name => page.getByRole("button", { name, exact: true });
const tab = name => page.getByRole("tab", { name, exact: true });
const composer = () => page.getByRole("textbox", { name: "聊天输入框" });
const command = cmd => server.executeCommand(cmd);
const queue = (sessionId, prompt) => command({ type: "session.queue", sessionId, operation: { action: "add", prompt } });
async function until(test, message) {
  const deadline = Date.now() + 10000;
  while (!await test()) {
    if (Date.now() > deadline) throw new Error(message);
    await pause(40);
  }
}
async function start(offlineCodex) {
  const reservation = createServer();
  const port = await bindTestPort(reservation);
  await new Promise(resolve => reservation.close(resolve));
  server = await createFlowServer({ dataDir: offlineCodex ? join(root, "recovery") : dataDir, port });
  const send = server.sessions.sendMessage.bind(server.sessions);
  server.sessions.sendMessage = (id, ...args) => {
    assert.equal(server.store.getAgentSession(id)?.providerId, offlineCodex ? "codex" : "mock");
    if (offlineCodex) {
      const agent = server.store.getSnapshot().installedAgents.find(a => a.providerId === "codex");
      assert.equal(agent.chatBinaryPath || agent.binaryPath, offlineCodex);
    }
    return send(id, ...args);
  };
}
async function launch(userData = profile) {
  app = await electron.launch({
    executablePath: electronPath, args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + userData,
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
    env: { ...process.env, FLOW_SERVER_URL: "http://127.0.0.1:" + server.port },
    timeout: 20000,
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on("pageerror", e => errors.push(e.message));
  await composer().waitFor();
}
async function stop() {
  await app?.close();
  app = undefined;
  await server?.close();
  server = undefined;
}

async function checkRecovery() {
  const win = process.platform === "win32", home = process.env.CODEX_HOME;
  const offline = join(root, win ? "fixture.cmd" : "fixture");
  const script = resolve("scripts/fixtures/codex-fork.mjs");
  mkdirSync(home, { recursive: true });
  writeFileSync(offline, win
    ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const mode = name => writeFileSync(join(home, "fork-fixture-mode"), name);
  const saved = () => readFileSync(join(home, "calls.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(c => c.method === "fork.saved");
  mode("normal");
  await start(offline);
  await command({ type: "agents.update", change: { kind: "profile", id: "codex", patch: { command: offline } } });
  const { mainWorktree } = await command({ type: "project.import", repoPath: project });
  const { session } = await command({ type: "session.create", providerId: "codex", surface: "chat",
    worktreeId: mainWorktree.id, title: "离线分叉", policy: "ask" });
  for (const prompt of ["第一轮", "第二轮", "仅原会话"]) {
    await command({ type: "session.send", sessionId: session.id, prompt });
    await until(() => server.store.getAgentSession(session.id).status === "idle", "Fixture turn failed");
  }
  const history = server.store.listSessionMessages(session.id);
  await launch(join(root, "recovery-profile"));
  mode("no-ack");
  await button("从此回答分叉").nth(1).click();
  const warning = page.getByRole("dialog", { name: "再次创建分叉？" });
  await warning.waitFor();
  assert.match(await warning.innerText(), /Codex 会话历史/);
  assert.ok(!(await warning.innerText()).includes(root));
  assert.ok(await warning.getByText("取消").evaluate(el => document.activeElement === el));
  await warning.getByText("取消").click();
  await stop();
  mode("normal");
  await start(offline);
  await launch(join(root, "recovery-profile"));
  const fork = button("从此回答分叉"), origin = page.locator(".fork-origin button");
  await fork.nth(1).click();
  await page.getByRole("dialog", { name: "再次创建分叉？" }).waitFor();
  assert.equal(saved().length, 1);
  assert.equal(server.store.getSnapshot().agentSessions.length, 1);
  await button("仍要创建新副本").click();
  await origin.waitFor();
  assert.equal(saved().length, 2);
  assert.equal(await page.locator(".message").count(), 4);
  await origin.click();
  await button("关闭查找").click();
  server.store.db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON session_forks
    BEGIN SELECT RAISE(ABORT, 'test rollback'); END`);
  await fork.first().click();
  await button("核验并恢复").waitFor();
  assert.equal(saved().length, 3);
  server.store.db.exec("DROP TRIGGER fail_receipt");
  await button("核验并恢复").click();
  await origin.waitFor();
  assert.equal(saved().length, 3);
  assert.equal(await page.locator(".message").count(), 2);
  assert.deepEqual(server.store.listSessionMessages(session.id), history);
  console.log("Fork recovery UI passed · cancel, restart, explicit retry, verified copy reuse");
}

try {
  await start();
  const { mainWorktree } = await command({ type: "project.import", repoPath: project });
  const { session: source } = await command({ type: "session.create", providerId: "mock", surface: "chat",
    worktreeId: mainWorktree.id, title: "原聊天", policy: "plan_readonly" });
  for (const prompt of ["第一轮", "选中的第二轮", "仅原会话可见的第三轮"]) {
    await command({ type: "session.send", sessionId: source.id, prompt });
    await until(() => server.store.getAgentSession(source.id).status === "idle", "Source turn failed");
  }
  const boundary = server.store.listSessionMessages(source.id)[3].id;
  await queue(source.id, "原会话待发");
  await launch();
  await button("原会话待发").waitFor();
  await composer().fill("原会话草稿");
  const action = button("从此回答分叉");
  assert.equal(await action.count(), 3);
  const gate = Promise.withResolvers();
  const requests = [];
  await page.route("**/api/command", async route => {
    const req = route.request();
    if (req.method() !== "POST" || req.postDataJSON().type !== "session.fork") return route.continue();
    requests.push(req.postDataJSON());
    if (requests.length !== 1) return route.continue();
    await gate.promise;
    // The runtime commits successfully, but this response is lost on the way back.
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    await route.fulfill({ response, status: 400, json: { ok: false, error: "分叉响应中断，请重试。" } });
  });
  await action.nth(1).evaluate(el => { el.click(); el.click(); });
  await until(() => requests.length === 1, "Duplicate fork dispatch");
  assert.ok(await action.evaluateAll(buttons => buttons.every(b => b.disabled)));
  assert.equal(await action.nth(1).getAttribute("aria-busy"), "true");
  gate.resolve();
  await page.getByText("分叉响应中断，请重试。").waitFor();
  await button("关闭提示").click();
  assert.equal(await composer().inputValue(), "原会话草稿");
  await action.nth(1).click();
  const origin = () => page.locator(".fork-origin button");
  await origin().waitFor();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].requestId, requests[1].requestId);
  assert.equal(requests[0].messageId, boundary);
  const sessions = server.store.getSnapshot().agentSessions;
  assert.equal(sessions.length, 2);
  const child = sessions.find(s => s.id !== source.id);
  assert.equal(await tab(child.title).getAttribute("aria-selected"), "true");
  assert.equal(await composer().inputValue(), "");
  assert.equal(await page.locator(".prompt-queue").count(), 0);
  assert.equal(await page.locator(".message").count(), 4);
  assert.equal(await page.getByText("仅原会话可见的第三轮").count(), 0);
  assert.equal(await origin().evaluate(el => el.closest("[data-message]").dataset.message), child.forkedFrom.inheritedMessageId);
  assert.match(await origin().innerText(), /原聊天/);
  if (process.argv.includes("--capture")) {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const bounds = await page.locator(".timeline").boundingBox();
    const rect = Object.fromEntries(Object.entries(bounds).map(([key, value]) => [key, Math.round(value)]));
    const png = await app.evaluate(async ({ BrowserWindow }, area) => {
      const win = BrowserWindow.getAllWindows()[0];
      await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
      return (await win.webContents.capturePage(area, { stayHidden: true, stayAwake: true })).toPNG().toString("base64");
    }, rect);
    mkdirSync("output/playwright", { recursive: true });
    writeFileSync("output/playwright/fork.png", Buffer.from(png, "base64"));
  }
  await composer().fill("分叉后的第一条");
  await composer().press("Enter");
  await until(() => server.store.listSessionMessages(child.id).at(-1)?.thinking?.includes("已加载 4 条历史消息"),
    "Child did not see only the inherited prefix");
  await queue(child.id, "分叉待发");
  await button("分叉待发").waitFor();
  await composer().fill("分叉草稿");
  await origin().click();
  await page.locator(`.message.found[data-message="${boundary}"]`).waitFor();
  await button("关闭查找").click();
  await button("原会话待发").waitFor();
  assert.equal(await composer().inputValue(), "原会话草稿");
  assert.equal(await button("分叉待发").count(), 0);
  await command({ type: "session.send", sessionId: source.id, prompt: "原会话继续" });
  await until(() => server.store.getAgentSession(source.id).status === "idle", "Parent turn did not finish");
  await tab(child.title).click();
  await button("分叉待发").waitFor();
  assert.equal(await composer().inputValue(), "分叉草稿");
  assert.equal(await page.getByText("原会话继续").count(), 0);
  await until(() => page.evaluate(() => {
    const saved = localStorage.getItem("flow.prompt-text.v1");
    return saved?.includes("原会话草稿") && saved.includes("分叉草稿");
  }), "Missing persisted drafts");
  await stop();
  await start();
  // Simulate a long suffix while the UI is closed. The selected reply and the
  // suffix share their first line, so only a jump by message id is reliable.
  const original = server.store.listSessionMessages(source.id);
  const now = Date.now();
  server.store.runInTx(() => {
    for (let i = 0; i < 240; i++) {
      server.store.insertSessionMessage({
        ...original[i % 2], id: crypto.randomUUID(), createdAt: new Date(now + i).toISOString(),
      });
    }
  });
  await launch();
  await origin().waitFor();
  await button("分叉待发").waitFor();
  assert.equal(await composer().inputValue(), "分叉草稿");
  await origin().click();
  const hit = page.locator(`.message.found[data-message="${boundary}"]`);
  await hit.waitFor();
  await until(() => hit.evaluate(el => {
    const target = el.getBoundingClientRect(), view = el.closest(".timeline").getBoundingClientRect();
    return target.bottom > view.top && target.top < view.bottom;
  }), "The source link did not bring the offscreen reply into view");
  await button("原会话待发").waitFor();
  assert.equal(await composer().inputValue(), "原会话草稿");
  await tab(child.title).click();
  await command({ type: "session.delete", sessionId: source.id });
  await page.getByText("分叉自已删除的会话").waitFor();
  assert.equal(await composer().inputValue(), "分叉草稿");
  assert.equal(await origin().count(), 0);
  // Normal first-response success must also open a usable nested fork, even
  // after deletion of the original conversation.
  await button("从此回答分叉").first().click();
  await origin().waitFor();
  const nested = server.store.getSnapshot().agentSessions.find(s => s.forkedFrom?.sessionId === child.id);
  assert.ok(nested);
  assert.equal(await tab(nested.title).getAttribute("aria-selected"), "true");
  assert.equal(await page.locator(".message").count(), 2);
  assert.ok((await origin().innerText()).includes(child.title));
  assert.equal(await composer().inputValue(), "");
  assert.equal(await page.locator(".prompt-queue").count(), 0);
  assert.deepEqual(errors, []);
  console.log("Fork UI passed · retry, boundary, independent turns, queues and drafts, restart, offscreen source and deletion");
  await stop();
  await checkRecovery();
  assert.deepEqual(errors, []);
} finally {
  await stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
}
