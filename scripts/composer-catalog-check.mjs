// Offline Electron regression. Run after npm run build.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

const root = mkdtempSync(join(tmpdir(), "flow-catalog-ui-"));
const put = (path, body = "offline") => {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body, { mode: 0o755 });
  return file;
};
const win = process.platform === "win32";
const marker = join(root, "unexpected-launch");
const fixture = put(win ? "offline.cmd" : "offline", win
  ? '@echo off\r\necho called > "' + marker + '"\r\nexit /b 1\r\n'
  : '#!/bin/sh\ntouch "' + marker + '"\nexit 1\n');
process.env.CODEX_HOME = join(root, "codex");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.HOME = process.env.USERPROFILE = root;
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(root, "runtime") });
const cmd = server.executeCommand;
const errors = [];
server.sessions.createSession = () => { errors.push("unexpected send"); throw new Error("unexpected send"); };
const discover = server.sessions.discover.bind(server.sessions);
let scenario = "normal", app;
const waiting = Promise.withResolvers(), resume = Promise.withResolvers(), returned = Promise.withResolvers();
const timeout = Promise.withResolvers();
server.sessions.discover = async request => {
  if (scenario === "failure") throw new Error("private failure details");
  if (scenario === "invalid") return { entries: [{ kind: "builtin", token: "/terminal", source: "forged" }] };
  if (scenario === "timeout") await timeout.promise;
  if (scenario === "late") {
    scenario = "normal";
    waiting.resolve(request.providerId);
    await resume.promise;
    returned.resolve();
    return { partial: false, entries: [{ token: "/late", kind: "command", source: "当前会话" }] };
  }
  return discover(request);
};
try {
  for (const id of ["claude", "codex"]) {
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: { command: fixture } } });
    assert.equal(server.store.getSnapshot().installedAgents.find(a => a.providerId === id).binaryPath, fixture);
  }
  await cmd({ type: "agents.update", change: { kind: "defaults", patch: { preferred: "claude", permission: "plan_readonly" } } });
  put("Alpha/.claude/commands/write.md");
  put("Alpha/.claude/skills/write/SKILL.md");
  put("Alpha/.claude/skills/alpha-task/SKILL.md");
  put("Alpha/.codex/skills/codex-only/SKILL.md");
  const attachment = put("Alpha/notes.txt");
  put("Beta/sample.txt");
  const { mainWorktree: alpha } = await cmd({ type: "project.import", repoPath: join(root, "Alpha") });
  const { mainWorktree: beta } = await cmd({ type: "project.import", repoPath: join(root, "Beta") });
  const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, args: [resolve("apps/desktop/dist-electron/main.cjs"),
      "--user-data-dir=" + join(root, "profile"), "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows"],
    env, timeout: 20000,
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  page.on("pageerror", error => errors.push(error.message));
  const button = name => page.getByRole("button", { name, exact: true });
  const select = wt => page.locator('[data-worktree="' + wt.id + '"]').click();
  const field = page.getByRole("textbox", { name: "聊天输入框" });
  const list = page.getByRole("listbox", { name: "快捷命令" });
  const option = (name, origin) => list.getByRole("option").filter({ hasText: name }).filter({ hasText: origin });
  const open = async () => { await field.fill(""); await field.fill("/"); await list.waitFor(); };
  await select(alpha);
  await field.fill("保留原文");
  await page.getByLabel("选择附件").setInputFiles(attachment);
  const attached = page.getByTitle("移除附件 notes.txt");
  await attached.waitFor();
  await button("附加文件").click();
  await page.getByRole("menuitem", { name: /快捷命令/ }).click();
  await option("/write", "Claude 技能").waitFor();
  assert.equal(await field.inputValue(), "保留原文 /");
  assert.equal(await list.getByRole("option").filter({ hasText: "Flow 内置" }).count(), 7);
  assert.equal(await list.getByRole("option").filter({ hasText: "/write" }).count(), 3);
  assert.doesNotMatch(await list.innerText(), /codex-only/);
  assert.match(await option("/write", "Claude 命令").innerText(), /\.claude\/commands/);
  if (process.argv.includes("--screenshot")) {
    mkdirSync("output/playwright", { recursive: true });
    await page.evaluate(() => document.fonts.ready.then(() =>
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
    const box = await list.boundingBox();
    const png = await app.evaluate(async ({ BrowserWindow }, rect) => {
      const win = BrowserWindow.getAllWindows()[0];
      return (await win.webContents.capturePage(rect, { stayHidden: true, stayAwake: true })).toPNG().toString("base64");
    }, Object.fromEntries(Object.entries(box).map(([key, value]) => [key, Math.round(value)])));
    writeFileSync("output/playwright/composer-catalog.png", Buffer.from(png, "base64"));
  }
  await option("/write", "Claude 命令").click();
  assert.equal(await field.inputValue(), "保留原文 /write ");
  await button("权限 · 只读规划").waitFor();
  await attached.waitFor();
  await field.fill("前文 /wr后文");
  await field.press("ArrowLeft");
  await field.press("ArrowLeft");
  await option("/write", "Claude 技能").waitFor();
  await field.press("ArrowDown");
  assert.equal(await option("/write", "Claude 技能").getAttribute("aria-selected"), "true");
  await field.press("Tab");
  await page.keyboard.insertText("继续");
  assert.equal(await field.inputValue(), "前文 /write 继续后文");
  await attached.waitFor();
  await button("权限 · 只读规划").waitFor();

  await field.fill("/alpha-");
  await option("/alpha-task", "Claude 技能").waitFor();
  await field.dispatchEvent("compositionstart");
  await list.waitFor({ state: "hidden" });
  await field.dispatchEvent("keydown", { key: "Enter", isComposing: true, keyCode: 229 });
  assert.equal(await field.inputValue(), "/alpha-");
  await field.dispatchEvent("compositionend");
  await option("/alpha-task", "Claude 技能").waitFor();
  await field.press("Enter");
  assert.equal(await field.inputValue(), "/alpha-task ");
  await attached.waitFor();

  scenario = "late";
  await open();
  await list.getByText("正在查找命令和技能…").waitFor();
  assert.equal(await waiting.promise, "claude");
  await button("模型和推理强度").click();
  await button("Codex").click();
  await page.keyboard.press("Escape");
  await open();
  await option("$codex-only", "Codex 技能").waitFor();
  resume.resolve();
  await returned.promise;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.doesNotMatch(await list.innerText(), /Claude|alpha-task|late/);
  await field.fill("/codex-");
  await field.press("Enter");
  assert.equal(await field.inputValue(), "$codex-only ");
  await attached.waitFor();

  // Switch workspaces with the same provider to isolate the worktree key.
  await button("模型和推理强度").click();
  await button("Claude").click();
  await page.keyboard.press("Escape");
  await open();
  await option("/alpha-task", "Claude 技能").waitFor();
  await select(beta);
  await open();
  await list.getByText("未发现智能体命令或技能").waitFor();
  assert.equal(await list.getByRole("option").count(), 7);
  await field.press("Escape");
  await list.waitFor({ state: "hidden" });
  assert.equal(await field.inputValue(), "/");
  put("Beta/.claude/commands/beta-new.md");
  await open();
  await option("/beta-new", "Claude 命令").waitFor();
  assert.doesNotMatch(await list.innerText(), /codex-only|alpha-task/);
  scenario = "failure";
  await open();
  await list.getByText(/发现失败/).waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(), /private failure|beta-new/);
  await option("/write", "Flow 内置").click();
  await button("权限 · 工作区可写").waitFor();
  assert.equal(await field.inputValue(), "");
  scenario = "invalid";
  await open();
  await list.getByText(/发现失败/).waitFor();
  assert.equal(await list.getByRole("option").count(), 7);
  assert.doesNotMatch(await list.innerText(), /forged/);
  scenario = "timeout";
  await open();
  await list.getByText("正在查找命令和技能…").waitFor();
  assert.equal(await list.getByRole("option").count(), 7);
  await list.getByText(/发现失败/).waitFor({ timeout: 12000 });
  timeout.resolve();
  scenario = "normal";
  await open();
  await option("/beta-new", "Claude 命令").waitFor();
  await field.fill("@sam");
  await page.getByRole("option").filter({ hasText: "sample.txt" }).waitFor();
  await field.press("Tab");
  assert.equal(await field.inputValue(), "@sample.txt ");
  assert.equal(server.store.getSnapshot().agentSessions.length, 0);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(errors, []);
  console.log("Composer catalog checks passed");
} finally {
  resume.resolve();
  timeout.resolve();
  await app?.close().catch(() => {});
  await server.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
