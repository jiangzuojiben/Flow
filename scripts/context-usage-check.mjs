// Run after npm run build. Only the disposable fixture may receive a prompt.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";
import { createFlowServer } from "../apps/server/dist/server.js";
import { importFixture, isolateCli } from "./fixtures/isolatedCli.mjs";
import { bindTestPort } from "./test-port.mjs";

const root = mkdtempSync(join(tmpdir(), "flow-context-"));
const home = join(root, "home"), cwd = join(root, "Flow");
const win = process.platform === "win32";
const cli = join(root, win ? "Offline Context.cmd" : "Offline Context");
const script = resolve("scripts/fixtures/context-usage.mjs");
let runtime, app;
try {
  mkdirSync(home);
  mkdirSync(cwd);
  isolateCli(home, { CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude") });
  writeFileSync(cli, win ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const listener = createServer();
  const port = await bindTestPort(listener);
  await new Promise(resolve => listener.close(resolve));
  const options = { port, dataDir: join(root, "runtime") };
  runtime = await createFlowServer(options);
  const cmd = runtime.executeCommand;
  const wt = await importFixture(cmd, cwd);
  const chats = new Map();
  for (const [id, title] of [["codex", "Codex"], ["claude", "Claude"], ["antigravity", "ACP"], ["pi", "Pi"]]) {
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: { command: cli } } });
    const agent = runtime.store.getSnapshot().installedAgents.find(a => a.providerId === id);
    assert.equal(agent.chatBinaryPath ?? agent.binaryPath, cli);
    const { session } = await cmd({ type: "session.create", providerId: id, worktreeId: wt.id, title,
      surface: "chat", policy: id === "pi" ? "plan_readonly" : "ask" });
    chats.set(title, session.id);
  }
  const errors = [];
  app = await electron.launch({
    executablePath: electronPath, args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile")],
    env: { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port },
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => errors.push(error.message));
  const tab = name => page.getByRole("tab", { name, exact: true }).click();
  const input = page.getByRole("textbox", { name: "聊天输入框" });
  const meter = page.locator(".context-usage");
  const details = page.getByRole("group", { name: "上下文用量详情" });
  async function send(title, expected, prompt = "检查上下文") {
    await tab(title);
    const id = chats.get(title);
    const count = runtime.sessions.listMessages(id).length;
    assert.equal(runtime.store.getSnapshot().agentSettings.profiles[runtime.store.getAgentSession(id).providerId].command, cli);
    await input.fill(prompt);
    await input.press("Enter");
    const until = Date.now() + 10000;
    while (runtime.sessions.listMessages(id).length === count || runtime.store.getAgentSession(id).status === "running") {
      assert.ok(Date.now() < until, title + " did not finish");
      await pause(30);
    }
    const session = runtime.store.getAgentSession(id);
    assert.equal(session.status, "idle", session.lastError);
    assert.deepEqual(session.contextUsage, expected);
    if (expected) {
      await meter.waitFor();
      assert.equal((await meter.innerText()).includes("估算"), expected.estimated);
      const count = n => n.toLocaleString("zh-CN");
      assert.ok((await meter.getAttribute("aria-label")).includes(count(expected.usedTokens) + " / " + count(expected.windowTokens)));
    } else await meter.waitFor({ state: "hidden" });
  }

  await input.waitFor();
  assert.equal(await meter.count(), 0);
  await send("Codex", { usedTokens: 12345, windowTokens: 128000, estimated: false });
  assert.match(await meter.innerText(), /12\.3K \/ 128K/);
  await meter.press("Enter");
  await details.waitFor();
  assert.match(await details.innerText(), /12,345 \/ 128,000 token/);
  await page.keyboard.press("Escape");
  await details.waitFor({ state: "hidden" });
  await send("Pi", { usedTokens: 2024, windowTokens: 8000, estimated: true });
  await send("ACP", { usedTokens: 512, windowTokens: 4096, estimated: true });
  await send("ACP", undefined, "换模型");
  await send("ACP", undefined, "缺失");
  await send("Claude", { usedTokens: 18000, windowTokens: 20000, estimated: true });
  assert.equal(await meter.getAttribute("data-critical"), "true");
  await input.fill("保留草稿");
  await meter.click();
  assert.match(await details.innerText(), /缓存读写.*不含草稿/);
  await page.keyboard.press("Escape");
  assert.equal(await input.inputValue(), "保留草稿");
  assert.ok(await input.evaluate(el => el === document.activeElement));
  // Keep the new WebSocket open without its first snapshot for two paints.
  const delayed = Promise.withResolvers(), resume = Promise.withResolvers();
  await page.routeWebSocket("**/ws", socket => {
    socket.connectToServer().onMessage(async frame => {
      delayed.resolve();
      await resume.promise;
      socket.send(frame);
    });
  });
  await runtime.close();
  runtime = undefined;
  await meter.waitFor({ state: "hidden" });
  runtime = await createFlowServer(options);
  await Promise.race([delayed.promise, pause(10000, null, { ref: false }).then(() => assert.fail("Reconnect timed out"))]);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await meter.count(), 0);
  resume.resolve();
  await meter.waitFor();
  assert.match(await meter.innerText(), /18K \/ 20K/);
  await tab("ACP");
  assert.equal(await meter.count(), 0);
  await tab("Codex");
  assert.match(await meter.innerText(), /12\.3K \/ 128K/);
  await page.getByRole("button", { name: "模型和推理强度" }).click();
  await page.getByLabel("指定模型").fill("other");
  await page.getByLabel("指定模型").press("Enter");
  await meter.waitFor({ state: "hidden" });
  await tab("Claude");
  await page.keyboard.press("Control+Shift+d");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(900, 650));
  await page.waitForFunction(() => innerWidth === 900 && document.querySelectorAll(".composer").length === 2);
  assert.equal(await meter.count(), 1);
  assert.ok(await meter.evaluate(el => el.parentElement.scrollWidth <= el.parentElement.clientWidth + 1 &&
    [...el.querySelectorAll("span")].every(s => s.scrollWidth <= s.clientWidth + 1)));
  await meter.click();
  const bounds = await details.boundingBox();
  assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 900 && bounds.y + bounds.height <= 650);
  assert.deepEqual(errors, []);
  console.log("Context usage passed · Codex, Claude, ACP, Pi, reconnect, model switch and narrow split");
} finally {
  await app?.close().catch(() => {});
  await runtime?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}
