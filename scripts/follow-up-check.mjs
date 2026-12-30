// Run after npm run build. Real Electron controls, an isolated profile and an
// offline app-server/exec stand-in. Refuse to launch any other agent.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

const root = mkdtempSync(join(tmpdir(), "flow-follow-up-ui-"));
const project = join(root, "project");
const log = join(root, "calls.jsonl");
process.env.TEST_FOLLOW_UP_LOG = log;
process.env.CODEX_HOME = join(root, "codex-home");
mkdirSync(project);
const win = process.platform === "win32";
const command = join(root, win ? "Offline Agent.cmd" : "Offline Agent");
const script = resolve("scripts/fixtures/follow-up.mjs");
writeFileSync(command, win
  ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${script}" %*\r\n`
  : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(root, "runtime") });
const snap = () => server.store.getSnapshot();
const session = () => snap().agentSessions[0];
const frames = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
const check = provider => {
  assert.equal(provider, "codex");
  assert.equal(snap().installedAgents.find(a => a.providerId === provider)?.binaryPath, command);
};
const create = server.sessions.createSession.bind(server.sessions);
server.sessions.createSession = request => { check(request.providerId); return create(request); };
const send = server.sessions.sendMessage.bind(server.sessions);
server.sessions.sendMessage = (id, ...args) => { check(server.store.getAgentSession(id)?.providerId); return send(id, ...args); };
const errors = [];
let app, page;
const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
async function until(test, message) {
  const deadline = Date.now() + 10000;
  while (!await test()) {
    if (Date.now() > deadline) throw new Error(message);
    await pause(40);
  }
}
async function shot(name) {
  if (name !== "failure") await page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const png = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    return (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG().toString("base64");
  });
  mkdirSync("output/playwright", { recursive: true });
  writeFileSync(resolve("output/playwright", "follow-up-" + name + ".png"), Buffer.from(png, "base64"));
}
try {
  await server.executeCommand({ type: "agents.update", change: { kind: "profile", id: "codex", patch: {
    command, permission: "ask", model: "offline", surface: "chat",
  } } });
  await server.executeCommand({ type: "project.import", repoPath: project });
  const env = { ...process.env, FLOW_SERVER_URL: "http://127.0.0.1:" + port, FLOW_E2E: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile"),
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
    env, timeout: 20000,
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => errors.push(error.message));
  const composer = page.getByRole("textbox", { name: "聊天输入框" });
  const picture = { name: "像素.png", mimeType: "image/png", buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=", "base64") };
  const tools = page.locator(".composer-tools");
  const rows = page.locator(".queued-row");
  const dialog = page.getByRole("dialog");
  const idle = () => until(() => session().status === "idle", "turn did not finish");
  const cleared = () => until(async () => !await composer.inputValue(), "composer was not cleared");
  const enter = async prompt => { await composer.fill(prompt); await composer.press("Enter"); await cleared(); };

  await button("权限 · 请求批准").waitFor();
  await enter("等待审批");
  await page.locator(".agent-approval").waitFor();
  await composer.fill("稍后处理");
  await tools.getByText("仅可排队").waitFor();
  assert.equal(await tools.locator(".send-now").count(), 0);
  await composer.press("Enter");
  await rows.waitFor();
  assert.equal(await rows.locator(".send-now").count(), 0);
  await button("暂停队列").click();
  await button("继续发送").waitFor();
  assert.equal(snap().agentApprovals.length, 1);
  await button("拒绝", page.locator(".agent-approval")).click();
  await button("补充指令", rows).waitFor();
  const original = session().turn.id;
  await composer.fill("结合附件继续");
  await page.getByLabel("选择附件").setInputFiles([
    { name: "说明.txt", mimeType: "text/plain", buffer: Buffer.from("检查边界条件") },
    picture,
  ]);
  await page.getByTitle("移除附件 像素.png").waitFor();
  await shot("steer");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(800, 650));
  await page.waitForFunction(() => innerWidth < 810);
  for (const element of [tools, rows, page.locator(".queued-list")])
    assert.ok(await element.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "narrow controls overflow");
  await shot("narrow");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1460, 920));
  await page.waitForFunction(() => innerWidth > 1450);
  await button("补充指令", tools).dblclick();
  await cleared();
  const steered = page.locator(".from-user").filter({ hasText: "结合附件继续" });
  await steered.getByText("说明.txt", { exact: true }).waitFor();
  await steered.getByAltText("像素.png").waitFor();
  // The transcript renders a chip. Verify the content at the offline agent.
  assert.match(frames().find(f => f.method === "turn/steer").params.input[0].text, /检查边界条件/);
  assert.equal(session().turn.id, original);
  assert.equal(session().queue.paused, true);
  assert.equal(session().policy, "ask");
  await button("补充指令", rows).click();
  await rows.waitFor({ state: "hidden" });
  assert.equal(session().turn.id, original);
  assert.equal(frames().filter(f => f.method === "turn/steer").length, 2);
  console.log("Queue-only during approval, explicit decline, composer/queue steer and attachments passed");

  // Deliver the request but drop its HTTP response. By the retry the original
  // turn has ended and the ordinary button reads 发送 again.
  const requests = [];
  await page.route("**/api/command", async route => {
    const op = route.request().postDataJSON()?.operation;
    if (op?.action === "add" && op.prompt === "结束") {
      requests.push(op.requestId);
      if (requests.length % 2 === 1) {
        const response = await route.fetch();
        assert.ok(response.ok());
        return route.abort("connectionreset");
      }
    }
    return route.continue();
  });
  for (const reload of [false, true]) {
    if (reload) await enter("新任务，相同的补充内容");
    await composer.fill("结束");
    await button("补充指令", tools).click();
    await page.locator(".toast[role=alert]").filter({ hasText: "草稿已保留" }).waitFor();
    await idle();
    if (reload) {
      await page.reload();
      await button("发送", tools).waitFor();
      // A hidden BrowserWindow on Windows can stop producing frames after a
      // reload. Request a fresh paint before Playwright checks click stability.
      await app.evaluate(async ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        win.webContents.setBackgroundThrottling(false);
        await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
      });
    }
    assert.equal(await composer.inputValue(), "结束");
    await button("发送", tools).click();
    await cleared();
    await page.locator(".toast[role=alert]").waitFor({ state: "hidden" });
    const turns = reload ? 2 : 1;
    assert.equal(requests.length, turns * 2);
    assert.ok(requests.at(-1) && requests.at(-1) === requests.at(-2));
    assert.equal(frames().filter(f => f.method === "turn/start").length, turns);
    assert.equal(frames().filter(f => f.method === "turn/steer").length, turns + 2);
    await until(async () => await page.getByText("本轮补充指令", { exact: true }).count() === turns + 2,
      "missing input after retry");
  }
  assert.notEqual(requests[0], requests[2]);
  await until(() => page.evaluate(() => !localStorage.getItem("flow.prompt-text.v1")?.includes("$queueRequests")),
    "sent draft kept a retry ID");
  console.log("Lost HTTP acknowledgement, natural completion, reload and independent new input passed");

  await enter("检查回执");
  await composer.fill("无回执");
  await button("补充指令", tools).click();
  await rows.getByRole("status").waitFor();
  await button("暂停队列").click();
  await button("继续发送").waitFor();
  assert.equal(session().queue.paused, true);
  await composer.press("Escape");
  await idle();
  await cleared();
  await button("核对回执").waitFor();
  assert.ok(await button("继续发送").isDisabled());
  await page.locator(".toast[role=alert]").filter({ hasText: "核对" }).waitFor();
  await button("关闭提示").click();
  await button("核对回执").click();
  await button("取消", dialog).click();
  assert.equal(session().queue.items[0].unconfirmed, true);
  await button("核对回执").click();
  await button("确认未送达，重新排队", dialog).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(session().queue.paused, true);
  await composer.fill("直接完成");
  await button("立即发送", tools).click();
  await cleared();
  await idle();
  assert.equal(session().queue.items[0].preview, "无回执");
  assert.equal(session().queue.paused, true);
  console.log("Pending pause and stop, ambiguous receipt recovery and one-off send over a paused queue passed");

  await button("权限 · 请求批准").click();
  await page.getByRole("menuitem", { name: /^允许修改工作区/ }).click();
  await button("权限 · 工作区可写").waitFor();
  await composer.fill("等待中断");
  await button("立即发送", tools).click();
  await cleared();
  await button("停止后发送", rows).waitFor();
  await composer.fill("保留在输入框");
  await button("停止后发送", tools).click();
  assert.match(await dialog.innerText(), /不会撤销.*暂停/);
  await shot("interrupt");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await composer.inputValue(), "保留在输入框");
  assert.equal(session().status, "running");
  await button("停止后发送", rows).click();
  await dialog.waitFor();
  const sessionId = session().id, old = session().turn.id;
  await server.executeCommand({ type: "session.abort", sessionId, turnId: old });
  await idle();
  await server.executeCommand({ type: "session.send", sessionId, prompt: "等待中断" });
  await until(() => session().turn?.action === "interrupt", "replacement was not started");
  await button("停止并发送", dialog).click();
  await dialog.getByRole("alert").filter({ hasText: /变更/ }).waitFor();
  await button("取消", dialog).click();
  assert.ok(session().turn.id !== old && session().status === "running");
  await button("停止后发送", rows).click();
  await button("停止并发送", dialog).click();
  await dialog.waitFor({ state: "hidden" });
  await idle();
  assert.equal(await composer.inputValue(), "保留在输入框");
  assert.equal(frames().filter(f => f.method === "exec" && f.prompt === "无回执").length, 1);
  await enter("等待中断");
  await composer.fill("改查单元测试");
  await button("停止后发送", tools).click();
  await button("停止并发送", dialog).click();
  await cleared();
  await idle();
  assert.equal(frames().filter(f => f.method === "exec" && f.prompt === "改查单元测试").length, 1);
  assert.equal(session().queue, undefined);
  assert.equal(session().policy, "worktree_write");
  console.log("Cancel, stale confirmation, queue and composer interrupt-and-send passed");

  // Once a new turn starts, its input belongs to the transcript. A failed
  // task is recoverable through the existing editor without an automatic retry.
  await enter("等待中断");
  await composer.fill("模拟执行失败");
  await page.getByLabel("选择附件").setInputFiles(picture);
  await page.getByTitle("移除附件 像素.png").waitFor();
  await button("停止后发送", tools).click();
  await button("停止并发送", dialog).click();
  await cleared();
  await until(() => session().status === "error", "failed replacement was not reported");
  const failed = page.locator(".from-user").filter({ hasText: "模拟执行失败" });
  await failed.hover();
  await button("再次编辑", failed).click();
  await page.getByTitle("移除附件 像素.png").waitFor();
  assert.equal(await composer.inputValue(), "模拟执行失败");
  assert.equal(frames().filter(f => f.method === "exec" && f.prompt === "模拟执行失败").length, 1);
  assert.deepEqual(errors, []);
  console.log("Recovering a failed replacement with its original attachment passed");
} catch (error) {
  if (page) await Promise.race([shot("failure").catch(() => {}), pause(2500)]);
  throw error;
} finally {
  await app?.close().catch(() => {});
  await server.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
