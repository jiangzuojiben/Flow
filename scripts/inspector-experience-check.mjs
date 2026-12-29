// Run after the normal desktop and server builds. Private profile, local-only
// workspaces and a PTY probe that prints cwd and never evaluates input.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";
import { createFlowServer } from "../apps/server/dist/server.js";
import { AgentSettingsService } from "../apps/server/dist/adapters/agentSettings.js";

const output = resolve("output/playwright/inspector-experience");
mkdirSync(output, { recursive: true });
const dir = mkdtempSync(join(output, "isolated-"));
const root = join(dir, "Alpha");
const folder = "src/lib & space";
const query = "recordName_";
let server, app;
const originalRefresh = AgentSettingsService.prototype.refresh;
async function check() {
  AgentSettingsService.prototype.refresh = async () => ({ detected: 0 });
  server = await createFlowServer({ port: 0, dataDir: join(dir, "runtime") });
  server.sessions.createSession = () => assert.fail("No agent allowed");
  for (const id of ["Alpha", "Beta"]) {
    const path = join(dir, id);
    mkdirSync(path);
    const stamps = { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    server.store.upsertProjectWithMainWorktree({
      ...stamps, id, name: id, repoPath: path, isGitRepo: false, defaultBranch: "folder",
    }, {
      ...stamps, id, projectId: id, name: id, path, branch: "folder", baseRef: "folder",
      baseCommit: "NONE", isMainCheckout: true, status: "ready",
    });
  }
  mkdirSync(join(root, folder), { recursive: true });
  mkdirSync(join(root, "test"));
  for (let i = 0; i < 5; i++) writeFileSync(join(root, folder, i + ".ts"), (query + " ").repeat(65));
  writeFileSync(join(root, "test/0.ts"), query);
  const search = async cursor => {
    const response = await fetch("http://127.0.0.1:" + server.port + "/api/command", {
      method: "POST", headers: { Origin: "file://", "Content-Type": "application/json" },
      body: JSON.stringify({ type: "files.search", worktreeId: "Alpha", query, includePositions: true,
        includePattern: "src/**", includeDirectory: "src", cursor }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, body.error);
    return body.result;
  };
  const first = await search();
  assert.equal(first.matches.length, 200);
  assert.equal(first.reason, "limit");
  const rest = await search(first.nextCursor);
  assert.equal(rest.matches.length, 125);
  assert.equal(rest.truncated, false);
  const hits = first.matches.concat(rest.matches);
  assert.ok(hits.every(hit => hit.path.startsWith(folder + "/")));
  assert.equal(new Set(hits.map(m => JSON.stringify([m.path, m.line, m.column]))).size, 325);
  console.log("Isolated search RPC passed: 200 + 125 distinct positions in src");
  if (process.argv.includes("--rpc-only")) return;
  const create = server.ptys.createSession.bind(server.ptys);
  server.ptys.createSession = params => {
    assert.equal(params.command, undefined);
    assert.equal(params.linkedAgentSessionId, undefined);
    assert.equal(params.cwd, realpathSync(join(root, folder)));
    return create({ ...params, terminalShell: { id: "cmd", file: process.execPath,
      args: ["-e", "console.log('CWD_OK=' + (process.cwd() === process.argv[1]));process.stdin.resume()", params.cwd] } });
  };

  const env = { ...process.env, FLOW_SERVER_URL: "http://127.0.0.1:" + server.port, FLOW_E2E: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({ executablePath: electronPath, env, timeout: 20000,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(dir, "profile")] });
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(10000);
  const select = id => page.locator('[data-worktree="' + id + '"]').click();
  const panel = page.getByLabel("右侧边栏", { exact: true });
  const button = name => panel.getByRole("button", { name, exact: true });
  const row = path => panel.locator(".tree-entry .file-row").and(panel.getByTitle(path, { exact: true }));
  const menu = name => page.getByRole("menuitem", { name });
  const input = panel.getByLabel("搜索文件内容");
  const rows = panel.locator(".match-row");
  await select("Alpha");
  await page.keyboard.press("Control+Shift+e");
  await row("src").click({ button: "right" });
  await menu("在此目录中搜索").click();
  assert.equal(await panel.getByLabel("包含路径").inputValue(), "src/**");
  await panel.getByLabel("排除路径").fill("*.spec.ts");
  await button("区分大小写").click();
  await input.fill(query);
  await button("加载更多匹配项").click();
  await panel.getByText("325 个匹配项 · 5 个文件", { exact: true }).waitFor();
  assert.equal(new Set(await rows.evaluateAll(nodes => nodes.map(node => node.title))).size, 325);
  await input.press("ArrowUp");
  await input.press("Enter");
  await page.locator(".cm-keyboard-hit").waitFor();
  assert.equal(await input.evaluate(el => document.activeElement === el), true);
  assert.equal(await page.locator(".cm-keyboard-hit").textContent(), query);
  await rows.last().click();
  await page.waitForFunction(text => getSelection()?.toString() === text, query);
  await button("源代码管理").click();
  await button("搜索").click();
  assert.equal(await input.inputValue(), query);
  assert.equal(await panel.getByLabel("排除路径").inputValue(), "*.spec.ts");
  assert.equal(await button("区分大小写").getAttribute("aria-pressed"), "true");
  await rows.nth(324).waitFor();
  assert.equal(await rows.last().getAttribute("aria-selected"), "true");
  await select("Beta");
  await page.waitForFunction(() => document.querySelector('[aria-label="搜索文件内容"]')?.value === "");
  await select("Alpha");
  await button("资源管理器").click();
  assert.equal(await row(folder + "/4.ts").getAttribute("aria-current"), "true");
  await row(folder).press("ArrowLeft");
  assert.equal(await row(folder).getAttribute("aria-expanded"), "false");
  await row(folder).press("ArrowRight");
  await row(folder).click({ button: "right" });
  await menu("在此新建终端").click();
  for (let i = 0; i < 150; i++) {
    const [terminal] = server.ptys.listSessions();
    if (terminal && server.ptys.getScrollback(terminal.id).includes("CWD_OK=true")) break;
    await pause(50);
  }
  const terminals = server.ptys.listSessions();
  assert.equal(terminals.length, 1);
  assert.match(server.ptys.getScrollback(terminals[0].id), /CWD_OK=true/);
  assert.deepEqual(errors, []);
  console.log("Inspector experience checks passed");
}

try {
  await check();
} finally {
  await app?.close();
  await server?.close();
  AgentSettingsService.prototype.refresh = originalRefresh;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
