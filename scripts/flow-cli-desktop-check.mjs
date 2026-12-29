import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

const command = promisify(execFile);
const cli = resolve(process.argv[2] || "apps/cli/dist/flow.mjs");

await withDesktopHarness({ failureName: "flow-cli-desktop-failure", offlineAgents: true, cliProfile: true }, async ({
  app, page, server, dir, project, until, shot, resize, previewUrl, importProjectViaPath, offlineAgent,
}) => {
  // A hidden window otherwise throttles painting even after the DOM has
  // received a tool update. Capture the same frame that passed the checks.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setBackgroundThrottling(false));
  const flow = async (...args) => {
    const env = { ...process.env, FLOW_E2E: "1", FLOW_ALLOW_MULTI_INSTANCE: "0" };
    const { stdout } = await command(process.execPath, [cli, "--port", String(server.port), "--data-dir",
      join(dir, "runtime"), ...args, "--json"], { cwd: project, windowsHide: true, timeout: 20000, env });
    const response = JSON.parse(stdout);
    assert.ok(response.ok, stdout);
    return response.result;
  };
  await importProjectViaPath();
  assert.ok((await flow("status")).app.running);
  const current = (await flow("worktree", "current")).worktree;
  const alternate = (await flow("worktree", "create", "second-target", "--activate")).worktree;
  assert.equal((await flow("worktree", "show", "active")).worktree.id, alternate.id);
  assert.equal((await flow("worktree", "show", "current")).worktree.id, current.id);
  assert.ok((await flow("worktree", "activate", current.id)).navigated);
  assert.equal((await flow("open", alternate.path, "--timeout", "15")).worktreeId, alternate.id);
  assert.equal((await flow("status")).projects, 1, "Opening a linked checkout should not import it again");
  assert.equal((await flow("open", ".", "--timeout", "15")).worktreeId, current.id);
  console.log("CLI open targeted the selected desktop profile and both Git checkouts");
  await flow("worktree", "rm", alternate.id, "--yes");
  for (const [provider, name] of [["codex", "Codex"], ["antigravity", "Antigravity"]]) {
    await flow("agents", "update", "--change", JSON.stringify({ kind: "profile", id: provider, patch: {
      enabled: true, command: offlineAgent, args: "--test-live-progress --test-hold-activity", permission: "ask", surface: "chat",
    } }));
    const chat = await flow("agent", "launch", "--agent", provider, "--surface", "chat", "--activate",
      "--title", provider === "codex" ? "核对待提交的改动" : "检查入口依赖",
      "--prompt", provider === "codex" ? "请检查当前分支有哪些待提交的修改。" : "请检查项目的入口文件和依赖关系。");
    const row = page.locator(".live-turn").filter({ hasText: name });
    await row.filter({ hasText: "正在使用工具" }).waitFor();
    const message = page.locator('[data-message="' + chat.requestId + '"]');
    await message.getByText(/任务进度.*1 \/ 2/).waitFor();
    await message.locator(".thinking-detail summary").filter({ hasText: /检查/ }).waitFor();
    await message.locator(".message-body").filter({ hasText: /我会/ }).waitFor();
    if (provider === "codex") {
      await message.locator("summary").filter({ hasText: "git status" }).click();
      await message.locator("pre").filter({ hasText: "src/index.ts" }).waitFor();
    }
    await row.locator("[role=timer]").filter({ hasNotText: /^0 秒$/ }).waitFor();
    await shot("flow-cli-" + provider);
    assert.ok((await flow("agent", "stop", chat.sessionId, "--request-id", chat.requestId)).aborted);
    await row.waitFor({ state: "hidden" });
    assert.equal((await flow("agent", "wait", chat.requestId)).outcome, "aborted");
  }
  console.log("Codex and Antigravity native RPC fixtures displayed content, summaries, plans and active tools");
  const adapter = server.sessions.adapters.get("mock");
  let emit, finish;
  adapter.runTurn = (req, send, signal) => new Promise((resolve, reject) => {
    emit = send;
    finish = () => resolve({ outputText: "入口文件正确。", durationMs: 5, exitCode: 0 });
    signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
    send({ type: "turn_progress", progress: "waiting" });
  });
  const { sessionId, requestId, navigated } = await flow("agent", "launch", "--agent", "mock",
    "--title", "检查项目入口", "--prompt", "请检查项目入口，告诉我文件结构是否正确。", "--activate");
  assert.equal(navigated, true);
  await until(() => emit, "Agent did not start");
  const live = page.locator(".live-turn");
  await live.filter({ hasText: "等待回复" }).waitFor();
  assert.match(await live.innerText(), /Flow Mock/);
  assert.equal(await page.getByText("正在处理…", { exact: true }).count(), 0);
  assert.equal(await page.locator(".message.from-agent .message-actions").count(), 0);
  emit({ type: "turn_progress", progress: "retrying" });
  await live.filter({ hasText: "正在重试" }).waitFor();
  emit({ type: "turn_progress", progress: "compacting" });
  await live.filter({ hasText: "正在压缩上下文" }).waitFor();
  emit({ type: "thinking_delta", text: "核对项目目录\n**检查应用的启动路径**" });
  await live.filter({ hasText: "正在思考" }).waitFor();
  await page.locator(".thinking-detail summary").filter({ hasText: "检查应用的启动路径" }).waitFor();
  const first = await live.locator("[role=timer]").textContent();
  await until(async () => await live.locator("[role=timer]").textContent() !== first, "elapsed clock stopped");
  await shot("flow-cli-thinking");
  const tool = { id: "a", name: "read", summary: "src/index.ts", status: "running", outputPreview: "正在读取入口" };
  emit({ type: "tool_activity", tool });
  await live.filter({ hasText: "正在使用工具" }).waitFor();
  await page.locator("[data-tool-state=running]").filter({ hasText: "src/index.ts" }).waitFor();
  assert.equal(await page.locator(".message.from-agent .animate-spin").count(), 1);
  await page.locator(".activity-detail summary").filter({ hasText: "读取文件" }).click();
  await page.getByText("正在读取入口", { exact: true }).waitFor();
  await shot("flow-cli-tool");
  emit({ type: "tool_activity", tool: { ...tool, status: "done", outputPreview: "export const greeting = 'Welcome to Flow'" } });
  emit({ type: "text_delta", text: "入口文件" });
  await live.filter({ hasText: "正在回复" }).waitFor();
  await page.reload();
  await page.locator(".from-agent .message-body").filter({ hasText: "入口文件" }).waitFor();
  assert.equal((await flow("agent", "read", sessionId)).messages.at(-1).content, "入口文件");
  emit({ type: "text_delta", text: "正确。" });
  await page.locator(".from-agent .message-body").getByText("入口文件正确。", { exact: true }).waitFor();
  await resize(865, 640);
  assert.ok(await live.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await shot("flow-cli-reconnected");
  finish();
  await live.waitFor({ state: "hidden" });
  assert.equal((await flow("agent", "wait", requestId)).outcome, "success");
  await page.locator(".from-agent .message-actions").filter({ hasText: "用时" }).waitFor();
  console.log("Desktop launch, progress, tool output, reconnect without duplicate content, duration and narrow layout passed");

  await resize(1460, 920);
  assert.equal((await flow("file", "open", "README.md")).navigated, false);
  appendFileSync(join(project, "README.md"), "Changed\n");
  const changes = await flow("file", "open-changed", "--mode", "both");
  assert.ok(changes.opened.includes("file:README.md") && changes.opened.includes("diff:README.md"));
  assert.equal(changes.navigated, false);
  await page.locator(".from-agent .message-body").filter({ hasText: "入口文件正确。" }).waitFor();
  assert.ok((await flow("file", "diff", "README.md", "--focus")).navigated);
  assert.ok((await flow("file", "open", "README.md", "--line", "1", "--column", "3", "--focus")).navigated);
  await page.locator(".cm-content").filter({ hasText: "Flow" }).first().waitFor();
  const view = await flow("browser", "open", previewUrl);
  assert.ok(view.navigated);
  assert.equal((await flow("browser", "wait", "--timeout", "10")).outcome, "success");
  await until(async () => (await flow("browser", "list")).tabs.some(t => t.id === view.tabId && t.title?.includes("隔离预览")),
    "browser tab did not reach the isolated preview");
  const png = join(dir, "preview.png");
  await flow("agent", "activate", sessionId);
  assert.ok((await flow("browser", "switch", view.tabId)).navigated);
  await flow("browser", "screenshot", "--output", png);
  assert.ok(readFileSync(png).length > 1000);
  await flow("browser", "close", view.tabId);
  assert.equal((await flow("browser", "list")).tabs.length, 0);
  const term = await flow("terminal", "create", "--focus", "--title", "源终端");
  assert.ok(term.navigated);
  const next = await flow("terminal", "split", term.handle, "--title", "新终端");
  assert.ok(next.navigated);
  await page.locator(".pane").nth(1).waitFor();
  assert.ok((await flow("terminal", "switch", term.handle)).navigated);
  await shot("flow-cli-terminal-split");
  await flow("terminal", "close", next.handle, "--yes");
  await flow("terminal", "close", term.handle, "--yes");
  assert.ok((await flow("agent", "activate", sessionId)).navigated);
  await page.locator(".from-agent .message-body").filter({ hasText: "入口文件正确。" }).waitFor();
  console.log("Editor, preview tab, screenshot, terminal split and desktop activation passed");
  if (process.platform === "win32") {
    await page.getByRole("button", { name: "新标签页", exact: true }).click();
    await page.getByRole("menuitem", { name: "设置默认 Shell" }).click();
    const pref = page.locator(".flow-cli-pref");
    await pref.locator(".shell-program").waitFor();
    assert.match(await pref.innerText(), /加入用户 PATH|从用户 PATH 移除/);
    await shot("flow-cli-settings");
    console.log("CLI PATH information displayed without changing the user's environment");
  }
});
