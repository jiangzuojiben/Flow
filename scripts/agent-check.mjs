import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";
import { checkCliReturn } from "./fixtures/cliReturn.mjs";

const requireFirstSetup = process.argv.includes("--require-first-setup");
assert.ok(!requireFirstSetup || !process.argv.includes("--quick"), "--quick skips the required first setup check");
const output = resolve("output/playwright");
mkdirSync(output, { recursive: true });
const root = mkdtempSync(join(tmpdir(), "flow-agent-ui-"));
const project = join(root, "Flow");
mkdirSync(project);
const win = process.platform === "win32";
const fixture = join(root, win ? "Offline Agent.cmd" : "Offline Agent");
const script = resolve("scripts/fixtures/agent.mjs");
writeFileSync(fixture, win
  ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${script}" %*\r\n`
  : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(root, "runtime") });
const createSession = server.sessions.createSession.bind(server.sessions);
const checkOffline = id => {
  if (id === "mock") return;
  assert.ok(["antigravity", "claude", "codex"].includes(id), "Only offline test adapters may start here");
  assert.equal(prefs().profiles[id]?.command, fixture);
  assert.equal(snap().installedAgents.find(a => a.providerId === id)?.binaryPath, fixture);
  assert.ok(prefs().permission !== "full-access" && prefs().profiles[id].permission !== "full-access");
};
server.sessions.createSession = request => {
  checkOffline(request.providerId);
  return createSession(request);
};
const sendMessage = server.sessions.sendMessage.bind(server.sessions);
server.sessions.sendMessage = (id, ...args) => {
  checkOffline(server.store.getAgentSession(id)?.providerId);
  return sendMessage(id, ...args);
};
const command = server.executeCommand;
const snap = () => server.store.getSnapshot();
const prefs = () => snap().agentSettings;
const save = (kind, patch, id) => command({ type: "agents.update", change: { kind, patch, id } });
const local = snap().installedAgents.filter(a => a.installed && a.providerId !== "mock");
const originalFetch = globalThis.fetch;
const registryCalls = [];
globalThis.fetch = async url => {
  const pkg = decodeURIComponent(new URL(url).pathname.slice(1, -"/latest".length));
  registryCalls.push(pkg);
  return Response.json({ name: pkg, version: "999.0.0" });
};
console.log("Detected", local.map(a => a.displayName));
const errors = [];
let app, page;
async function until(test, message) {
  const deadline = Date.now() + 8000;
  while (!await test()) {
    if (Date.now() > deadline) throw new Error(message);
    await pause(40);
  }
}
async function resize(width, height) {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), [width, height]);
  await page.waitForFunction(w => Math.abs(innerWidth - w) < 2, width);
}
async function shot(name) {
  await page.evaluate(() => document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))));
  const png = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    return (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG().toString("base64");
  });
  writeFileSync(join(output, name + ".png"), Buffer.from(png, "base64"));
}
const button = (name, parent = page) => parent.getByRole("button", { name, exact: true });
const menu = name => page.getByRole("menuitem", { name });
try {
  await command({ type: "project.import", repoPath: project });
  const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile"),
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
    env, timeout: 20000,
  });
  page = await app.firstWindow();
  page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
  page.setDefaultTimeout(8500);
  const composer = page.getByRole("textbox", { name: "聊天输入框" });
  await composer.waitFor();
  await composer.click();
  await composer.fill("保留未发送的草稿");
  await page.keyboard.press("Control+,");
  const window = page.getByRole("dialog", { name: "设置", exact: true });
  await window.waitFor();
  const radio = name => window.getByRole("radio", { name });
  assert(await radio("聊天").isChecked());
  await resize(2560, 1392);
  await shot("agents-wide");
  const geometry = await window.evaluate(el => Object.fromEntries(
    [".settings-main", ".pref-content", ".surface-options", ".surface-tile", ".pref-permissions", ".agent-catalog", ".agent-summary"]
      .map(css => {
        const item = el.querySelector(css);
        const { x, y, width, height } = item.getBoundingClientRect();
        return [css, [x, y, width, height, getComputedStyle(item).backgroundColor]];
      })
  ));
  console.log(geometry);
  assert.equal(geometry[".settings-main"][0], 296);
  assert.equal(geometry[".pref-content"][2], 720);
  assert.ok(Math.abs(geometry[".pref-content"][0] - 1060) < 3);
  assert.ok(Math.abs(geometry[".surface-options"][1] - 241) < 5);
  assert.ok(Math.abs(geometry[".agent-catalog"][1] - 961) < 10);
  assert.equal(await window.locator(".agent-catalog").first().locator("article").count(), local.length);
  await resize(1460, 920);
  await shot("agents");
  await resize(800, 650);
  assert(await window.locator(".settings-scroll").evaluate(el => el.scrollWidth === el.clientWidth));
  await shot("agents-narrow");
  await resize(1480, 960);
  if (!process.argv.includes("--quick")) {
    await agentChecks(window, radio, composer);
  }
  assert.deepEqual(errors, []);
  rmSync(join(output, "agents-failure.png"), { force: true });
  console.log("Agent settings checks passed");
} catch (error) {
  if (page) {
    console.error((await page.locator("body").innerText().catch(() => "")).slice(0, 600));
    await shot("agents-failure").catch(() => {});
  }
  throw error;
} finally {
  await app?.close().catch(() => {});
  await server.close();
  globalThis.fetch = originalFetch;
  rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}

async function agentChecks(window, radio, composer) {
  await window.locator(".surface-tile").nth(1).click();
  await until(() => prefs().surface === "cli", "global surface did not save");
  await until(() => radio("终端").isChecked(), "terminal tile did not update");
  await button("按智能体选择").click();
  await until(() => window.locator(".agent-groups").evaluate(el => el.getBoundingClientRect().y < 130), "installed rows did not scroll into view");
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await shot("agents-installed");
  await button("刷新", window).click();
  await page.getByText(/已重新检测，找到/).waitFor();
  const find = window.getByRole("textbox", { name: "搜索设置" });
  await page.keyboard.press("Control+f");
  await find.fill("权限");
  await find.press("Enter");
  await until(() => button("权限", window.locator(".settings-main")).evaluate(el => document.activeElement === el), "permission search did not focus its control");
  const isolate = window.getByRole("switch", { name: "隔离 Codex 终端" });
  const hint = window.getByRole("switch", { name: "共享服务提醒" });
  await isolate.click();
  await until(() => prefs().codexTerminalIsolation === false, "isolation setting did not save");
  await hint.waitFor({ state: "hidden" });
  await isolate.click();
  await until(() => prefs().codexTerminalIsolation, "isolation setting did not reset");
  await hint.waitFor({ state: "visible" });
  assert.equal(registryCalls.length, 0);
  const packages = local.filter(a => a.npmPackage && a.enabled !== false);
  const checkUpdates = button("检查更新", window);
  if (packages.length) {
    await checkUpdates.click();
    await until(() => window.locator(".cli-release").count().then(n => n === packages.length), "update rows missing");
    assert.deepEqual(registryCalls.toSorted(), packages.map(a => a.npmPackage).toSorted());
    assert.equal(await window.getByRole("button", { name: "复制更新命令" }).count(), packages.length);
    const reminders = window.getByRole("switch", { name: "更新提醒" });
    await reminders.click();
    await until(() => prefs().checkCliUpdates, "reminders did not enable");
    await reminders.click();
    await until(() => !prefs().checkCliUpdates, "reminders did not disable");
  } else assert.equal(await checkUpdates.isDisabled(), true);
  await page.keyboard.press("Control+f");
  await find.fill("缓存");
  await find.press("Enter");
  const timer = window.getByRole("switch", { name: "缓存计时器" });
  await until(() => timer.evaluate(el => document.activeElement === el), "cache search did not focus its control");
  await timer.click();
  await window.getByLabel("计时器时长").selectOption("60");
  await button("清除搜索", window).click();
  await shot("agents-behavior");
  await button("返回应用").click();
  await composer.waitFor();
  assert.equal(await composer.inputValue(), "保留未发送的草稿");
  await button("Flow 设置").click();
  assert.equal(await window.getByLabel("计时器时长").inputValue(), "60");
  await button("默认智能体", window).click();
  await menu("Flow Mock").click();
  await until(() => prefs().preferred === "mock", "default not saved");
  await page.keyboard.press("Escape");
  await window.waitFor({ state: "hidden" });
  await page.keyboard.press("Control+Shift+U");
  await until(() => snap().agentSessions.some(s => s.surface === "cli" && s.providerId === "mock"), "CLI launch did not follow defaults");
  const id = snap().agentSessions.find(s => s.providerId === "mock").activeTerminalId;
  await until(() => server.ptys.getScrollback(id).includes("mock-cli>"), "mock terminal did not start");
  await button("返回聊天").click();
  await composer.waitFor();
  await checkCliReturn({ server, sessionId: snap().agentSessions.find(s => s.providerId === "mock").id, page, button, until, composer });
  await page.keyboard.press("Control+,");
  await window.waitFor();
  await window.locator(".surface-tile").first().click();
  await until(() => prefs().surface === "chat", "chat preference did not save");
  await button("权限", window).click();
  await menu("完全访问").click();
  await button("取消", page.getByRole("dialog", { name: /完全访问/ })).click();
  assert.equal(prefs().permission, "worktree_write");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Shift+U");
  await page.getByText("开始与 Flow Mock 聊天").waitFor();
  await configureAgent(window);
  await approvals(window, composer);
  await configuredAppearance(window);
  await questions(composer);
}

async function questions(composer) {
  await resize(1460, 920);
  await shot("agents-enabled");
  await save("profile", { enabled: true, command: fixture, args: "--test-questions --test-suggestion", permission: "ask", surface: "chat" }, "claude");
  await command({ type: "agents.update", change: { kind: "environment", id: "claude", name: "CLAUDE_CONFIG_DIR", value: join(root, "claude") } });
  await save("defaults", { preferred: "claude" });
  await page.keyboard.press("Control+,");
  await button("默认智能体").filter({ hasText: "Claude" }).waitFor();
  await button("关闭设置").click();
  await page.keyboard.press("Control+Shift+U");
  await page.getByText("开始与 Claude 聊天").waitFor();
  await composer.fill("帮我检查一下登录流程，开始之前先确认范围。");
  await composer.press("Enter");
  const form = page.getByRole("form", { name: "智能体提问" });
  await form.waitFor();
  assert.ok(await button("切换至 CLI").isDisabled());
  await button("会话中心").click();
  const center = page.getByRole("dialog", { name: "会话中心" });
  await center.getByRole("button", { name: /^待回答 · / }).click();
  await form.waitFor();
  assert.equal(snap().agentApprovals.length, 1, "Navigating to a question must not submit an answer");
  await button("1 项待回答").click();
  await page.locator(".activity-item-btn").filter({ hasText: "待回答" }).click();
  const next = button("下一题", form);
  assert.ok(await next.isDisabled());
  await form.getByRole("checkbox", { name: /登录页面/ }).check();
  await form.getByRole("checkbox", { name: /会话管理/ }).check();
  await shot("agents-choices");
  await next.click();
  const submit = button("提交回答", form);
  assert.ok(await submit.isDisabled());
  await form.getByLabel("自定义回答 2").fill("未登录时回到登录页");
  await button("上一题", form).click();
  assert.ok(await form.getByRole("checkbox", { name: /登录页面/ }).isChecked());
  await next.click();
  assert.equal(await form.getByLabel("自定义回答 2").inputValue(), "未登录时回到登录页");
  assert.ok(await submit.isEnabled());
  await shot("agents-questions");
  await submit.click();
  await form.waitFor({ state: "hidden" });
  await until(() => snap().agentSessions.some(s => s.providerId === "claude" && s.status === "idle"), "Question did not resolve");
  assert.equal(snap().agentApprovals.length, 0);
  await page.locator(".prompt-suggestion").getByText("请补充登录状态过期的测试").waitFor();
  assert.ok(await composer.evaluate(el => el === document.activeElement), "Focus did not return after answering");
  await page.keyboard.press("Tab");
  assert.equal(await composer.inputValue(), "请补充登录状态过期的测试");
  await composer.fill("");
  console.log("Grouped questions, inbox, custom text and multiple selections passed");

  await save("profile", { enabled: true, command: fixture, args: "--test-questions --test-recommended --test-live-progress",
    permission: "worktree_write", surface: "chat" }, "codex");
  await command({ type: "agents.update", change: { kind: "environment", id: "codex", name: "CODEX_HOME", value: join(root, "codex") } });
  await save("defaults", { preferred: "codex" });
  await page.keyboard.press("Control+,");
  await button("默认智能体").filter({ hasText: "Codex" }).waitFor();
  await button("关闭设置").click();
  await page.keyboard.press("Control+Shift+U");
  await page.getByText("开始与 Codex 聊天").waitFor();
  await composer.fill("请先确认登录检查的范围。");
  await composer.press("Enter");
  await form.getByText("推荐", { exact: true }).waitFor();
  assert.equal(await form.getAttribute("data-provider"), "codex");
  await page.locator(".live-turn").filter({ hasText: "Codex" }).filter({ hasText: "等待回答" }).waitFor();
  await page.locator(".thinking-detail summary").filter({ hasText: "检查当前分支和文件状态" }).waitFor();
  await page.locator(".from-agent .message-body").filter({ hasText: "我会先检查工作区的改动。" }).waitFor();
  assert.equal(await form.getByRole("textbox").count(), 0);
  await shot("agents-codex-choices");
  await form.getByRole("radio", { name: /登录页面/ }).click();
  await form.getByLabel("自定义回答 2").fill("保留原始草稿");
  assert.ok(await submit.isEnabled());
  await submit.click();
  await form.waitFor({ state: "hidden" });
  await page.locator(".from-agent").filter({ hasText: "已收到回答" }).waitFor();
  assert.equal(snap().agentApprovals.length, 0);
  console.log("Codex workspace choices, recommended label and automatic next step passed");
}

async function configureAgent(window) {
  await page.keyboard.press("Control+,");
  await window.waitFor();
  await relocationCheck(window);
  await page.keyboard.press("Control+f");
  const search = window.getByRole("textbox", { name: "搜索设置" });
  await search.fill("agy");
  await search.press("Enter");
  const selector = '[data-agent="antigravity"]';
  const row = window.locator(selector);
  const antigravity = () => snap().installedAgents.find(a => a.providerId === "antigravity");
  const firstSetup = !antigravity().installed;
  if (requireFirstSetup) {
    assert.ok(firstSetup, "First setup requires a clean runner without a preinstalled Antigravity CLI");
  }
  if (firstSetup) {
    assert.equal(prefs().profiles.antigravity?.command, undefined);
    await window.getByRole("region", { name: "可安装", exact: true }).locator(selector).waitFor();
    assert.equal(await row.locator(".agent-modes").count(), 0);
  }
  const field = name => row.getByLabel(name, { exact: true });
  const change = async (name, key, text) => {
    await field(name).fill(text);
    await field(name).press("Enter");
    await until(() => prefs().profiles.antigravity?.[key] === text, key + " did not save");
    await until(() => field(name).isEnabled(), "field stayed busy");
  };
  await change("命令", "command", fixture);
  await until(() => antigravity().installed && antigravity().binaryPath === fixture,
    "server did not detect the configured Antigravity command");
  await window.getByRole("region", { name: "已安装", exact: true }).locator(selector).waitFor();
  // Check the live row before clearing search or reopening settings can trigger a relayout.
  const toggle = row.getByRole("switch", { name: "启用 Antigravity" });
  await until(async () => await button("聊天", row).isVisible() && await button("CLI", row).isVisible()
    && await toggle.isVisible(), "Antigravity detected but mode buttons or enable switch have no visible layout");
  await button("清除搜索").click();
  await toggle.click();
  await until(() => !prefs().profiles.antigravity.enabled && row.getByRole("button", { name: "CLI" }).isDisabled(), "disabled CLI still clickable");
  await toggle.click();
  await until(() => toggle.isChecked(), "did not enable the agent again");
  await button("CLI", row).click();
  await until(() => prefs().profiles.antigravity.surface === "cli", "individual surface not applied");
  await button("聊天", row).click();
  await until(() => prefs().profiles.antigravity.surface === "chat", "individual chat not applied");
  if (firstSetup) console.log("Antigravity first setup passed: detected, moved, toggled and switched modes");
  await button("Antigravity 权限", row).click();
  await menu(/^请求批准/).click();
  await until(() => prefs().profiles.antigravity.permission === "ask", "individual permission not applied");
  await row.locator(".agent-meta code").click();
  assert.ok(await row.locator(".agent-details").isVisible(), "command click collapsed the editor");
  await row.locator(".agent-info-button").click();
  await button("Antigravity 单独权限", row).click();
  await menu("与所有智能体相同").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".popup").waitFor({ state: "hidden" });
  await until(() => antigravity().models?.some(m => m.id === "offline"), "models were not discovered before first turn");
  await field("默认模型").selectOption("offline");
  await until(() => prefs().profiles.antigravity?.model === "offline", "model did not save");
  await change("启动参数", "args", '--tag "Flow Agent"');
  await button("添加变量", row).click();
  await field("变量名").fill("DEMO_COLOR");
  await row.getByLabel("变量值").fill("e2e-private");
  await button("保存", row).click();
  await row.locator(".agent-env-row").waitFor();
  assert.ok(!JSON.stringify(snap()).includes("e2e-private"));
  assert.ok(!(await row.innerText()).includes("e2e-private"));
  assert.equal(antigravity().binaryPath, fixture);
  await button("检查版本", row).click();
  await button("v1.0.4", row).waitFor();
  await row.evaluate(el => el.scrollIntoView({ block: "center" }));
  await shot("agents-details");
  await resize(800, 650);
  assert.ok(await row.evaluate(el => el.scrollWidth <= el.clientWidth));
  await resize(1480, 960);
  await button("替换", row).click();
  await row.getByLabel("变量值").fill("replaced");
  await button("保存", row).click();
  await row.locator(".agent-env-form").waitFor({ state: "hidden" });
  await button("删除变量 DEMO_COLOR", row).click();
  await until(() => !prefs().profiles.antigravity.envNames, "environment variable did not clear");
  await command({ type: "agents.update", change: { kind: "environment", id: "antigravity", name: "GEMINI_HOME", value: join(root, "gemini-home") } });
  await button("Antigravity 操作", row).click();
  await menu("设为默认智能体").click();
  await until(() => prefs().preferred === "antigravity", "row menu did not change default");
  await window.locator(".surface-tile").last().click();
  await until(() => prefs().surface === "cli", "global surface did not change");
  assert.equal(prefs().profiles.antigravity.surface, "chat");
  await button("关闭设置").click();
  console.log("Per-agent overrides, manual detection, disable, search and environment editing passed");
}

async function relocationCheck(window) {
  const missing = snap().installedAgents.find(a => !a.installed && a.providerId !== "mock" && a.providerId !== "antigravity");
  if (!missing) return;
  const id = missing.providerId;
  const row = window.locator(`[data-agent="${id}"]`);
  await row.locator(".agent-info-button").click();
  await button("添加变量", row).click();
  await row.getByLabel("变量名").fill("PENDING");
  const value = row.getByLabel("变量值");
  await value.fill("temporary");
  for (const detected of [true, false]) {
    await save("profile", { command: detected ? fixture : null }, id);
    const list = window.getByRole("region", { name: detected ? "已安装" : "可安装", exact: true });
    await list.locator(`[data-agent="${id}"] .agent-env-form`).waitFor();
    assert.equal(await value.inputValue(), "temporary");
    assert.ok(await value.evaluate(el => document.activeElement === el), "input lost focus after a detection change");
    const order = await list.locator("[data-order]").evaluateAll(items => items.map(el => Number(el.dataset.order)));
    assert.deepEqual(order, order.slice().sort((a, b) => a - b));
  }
  await button("取消编辑变量", row).click();
  await row.locator(".agent-info-button").click();
  console.log("Installed/available transitions preserved draft, focus and order");
}

async function approvals(window, composer) {
  await window.waitFor({ state: "hidden" });
  await page.keyboard.press("Control+Shift+U");
  await page.getByText("开始与 Antigravity 聊天").waitFor();
  await composer.fill("检查一下项目的入口文件");
  await composer.press("Enter");
  const approval = page.locator(".agent-approval");
  await approval.waitFor();
  const session = snap().agentSessions.find(s => s.providerId === "antigravity");
  await page.locator(".live-turn").filter({ hasText: "Antigravity" }).filter({ hasText: "等待你的审批" }).waitFor();
  await page.locator(".thinking-detail summary").filter({ hasText: "正在检查" }).waitFor();
  assert.equal(session.model, "offline");
  assert.equal(session.policy, "ask");
  assert.equal(session.surface, "chat");
  await shot("agents-approval");
  await button("1 项待审批").click();
  await page.locator(".activity-item-btn").filter({ hasText: "待审批" }).click();
  await button("允许一次", approval).click();
  await page.getByText("已读取 src/index.ts", { exact: true }).first().waitFor();
  await until(() => !snap().agentApprovals?.length, "approval was not resolved");
  await composer.fill("再检查一次");
  await composer.press("Enter");
  await button("拒绝", approval).click();
  await page.getByText("已取消 src/index.ts", { exact: true }).first().waitFor();
  await until(() => server.store.getAgentSession(session.id)?.status === "idle", "ACP did not finish");
  assert.ok((await page.locator(".model-trigger").first().innerText()).includes("本地模型"));
  await page.keyboard.press("Control+Shift+j");
  await until(() => server.store.getAgentSession(session.id)?.surface === "cli", "ACP chat did not open terminal");
  const terminalId = server.store.getAgentSession(session.id).activeTerminalId;
  await until(() => server.ptys.getScrollback(terminalId).includes("offline-session"), "terminal did not resume ACP session");
  await button("返回聊天").click();
  await until(() => server.store.getAgentSession(session.id)?.surface === "chat", "terminal did not return to ACP chat");
  await composer.waitFor();
  assert.equal(server.sessions.listMessages(session.id).length, 4);
  await page.keyboard.press("Control+k");
  const quick = page.getByRole("combobox", { name: "搜索内容" });
  await quick.fill("agy 设置");
  await quick.press("Enter");
  await window.locator('[data-agent="antigravity"] .agent-details').waitFor();
  await page.keyboard.press("Control+f");
  const find = window.getByRole("textbox", { name: "搜索设置" });
  await find.fill("agy 启动参数");
  await find.press("Enter");
  await until(() => window.getByRole("textbox", { name: "启动参数", exact: true }).evaluate(el => document.activeElement === el),
    "agent field lookup did not focus the right row");
  await button("关闭设置", window).click();
  await window.waitFor({ state: "hidden" });
  console.log("Offline ACP roundtrip, inbox, decisions, terminal resume and targeted search passed");
}

async function configuredAppearance(window) {
  await page.keyboard.press("Control+,");
  await window.waitFor();
  const row = window.locator('[data-agent="antigravity"]');
  await button("全部跟随默认权限", window).click();
  const follow = page.getByRole("dialog", { name: "全部跟随默认权限？" });
  await button("取消", follow).click();
  assert.equal(prefs().profiles.antigravity.permission, "ask");
  await button("全部跟随默认权限", window).click();
  await button("确认跟随", follow).click();
  await until(() => !prefs().profiles.antigravity.permission, "permission override did not clear");
  assert.equal(prefs().profiles.antigravity.surface, "chat");
  assert.equal(prefs().profiles.antigravity.command, fixture);
  assert.equal(prefs().profiles.antigravity.model, "offline");
  await button("Antigravity 操作", row).click();
  await menu("重置此智能体").click();
  await button("重置智能体", page.getByRole("dialog", { name: /重置 Antigravity/ })).click();
  await until(() => !prefs().profiles.antigravity, "profile not reset");
  // Match the supplied example in this disposable UI profile only. No command
  // or prompt is launched while previewing full access.
  await window.locator(".surface-tile").first().click();
  await until(() => prefs().surface === "chat", "surface did not reset");
  await button("权限", window).click();
  await menu(/^完全访问/).click();
  await button("启用完全访问", page.getByRole("dialog", { name: /完全访问/ })).click();
  await until(() => prefs().permission === "full-access", "full access confirmation did not save");
  for (const agent of local) {
    if (!["codex", "antigravity"].includes(agent.providerId)) await save("profile", { enabled: false }, agent.providerId);
  }
  await resize(2560, 1392);
  const dsh = window.locator('[data-agent="dsh"]');
  if (local.some(a => a.providerId === "dsh")) await button("展开 DeepSeek Harness", dsh).click();
  await window.locator(".settings-scroll").evaluate(el => { el.scrollTop = 0; });
  await window.locator(".agent-catalog").first().evaluate(el => { el.scrollTop = 0; });
  await until(() => window.locator(".agent-row .pref-switch").evaluateAll(buttons => buttons.every(el => {
    const active = el.getAttribute("aria-checked") === "true";
    const dx = el.firstElementChild.getBoundingClientRect().x - el.getBoundingClientRect().x;
    return getComputedStyle(el).backgroundColor === (active ? "rgb(238, 238, 238)" : "rgb(68, 68, 68)") &&
      Math.abs(dx - (active ? 19 : 3)) < 1;
  })), "a switch does not reflect its actual enabled state");
  await shot("agents-configured");
  await save("defaults", { permission: "ask", preferred: "mock" });
  await button("关闭设置").click();
  await window.waitFor({ state: "hidden" });
  const active = snap().installedAgents.filter(a => a.installed && a.enabled !== false && a.providerId !== "mock");
  const pills = page.locator(".quota-strip .quota-pill");
  await until(async () => await pills.count() === active.length, "disabled agents leaked into the status strip");
  for (const agent of active) {
    assert.ok(await pills.evaluateAll((els, name) => els.some(el =>
      el.getAttribute("aria-label")?.startsWith(name + " · ")), agent.displayName), "Missing " + agent.displayName);
  }
  console.log("Confirmation, reset and screenshot parity passed");
}
