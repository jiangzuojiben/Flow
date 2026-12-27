import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

// Run after npm run build. Add --multi-pane to exercise a third, nested pane
// on builds with multi-level splits. No agent or external website is needed.
const root = mkdtempSync(join(tmpdir(), "flow-tab-search-"));
const project = join(root, "Alpha");
const other = join(root, "Beta");
let app, server, page;
let visits = 0;
const fixture = createServer((req, res) => {
  if (req.url.startsWith("/preview")) visits++;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  const title = req.url.startsWith("/preview/next") ? "第二页" : "隔离预览";
  res.end('<title>' + title + '</title><script>if (window.require || window.flowDesktop || window.process) document.title = "Unisolated"</script>');
});

try {
  for (const folder of ["src", "lib", "docs"]) {
    mkdirSync(join(project, folder), { recursive: true });
    writeFileSync(join(project, folder, "入口.ts"), "first\nsecond\nthird\n");
  }
  writeFileSync(join(project, "延迟文件.md"), "Alpha");
  mkdirSync(other);
  writeFileSync(join(other, "其他文件.md"), "Beta");
  process.env.GIT_CEILING_DIRECTORIES = root;
  process.env.CODEX_HOME = join(root, "codex");
  const reservation = createServer();
  const port = await bindTestPort(reservation);
  await new Promise(resolve => reservation.close(resolve));
  server = await createFlowServer({ port, dataDir: join(root, "runtime") });
  server.sessions.createSession = () => assert.fail("Search must not start an agent");
  server.ptys.createSession = () => assert.fail("Search must not start a terminal");
  const { mainWorktree: alpha } = await server.executeCommand({ type: "project.import", repoPath: project });
  const { mainWorktree: beta } = await server.executeCommand({ type: "project.import", repoPath: other });
  const address = "http://127.0.0.1:" + await bindTestPort(fixture) + "/preview?source=fixture";
  const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + server.port };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile")],
    env, timeout: 20000,
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(8500);
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  const press = key => page.keyboard.press(key);
  const pane = index => page.locator(".pane").nth(index);
  const add = index => pane(index).getByRole("button", { name: "新标签页", exact: true });
  const input = page.getByRole("combobox", { name: "搜索标签、文件或网址" });
  const menu = page.getByRole("menu", { name: "新标签页" });
  const options = menu.getByRole("option");
  const selected = menu.getByRole("option", { selected: true });
  const focused = field => field.evaluate(el => document.activeElement === el);
  const open = async (index, text = "") => {
    await add(index).click();
    await input.waitFor();
    assert.ok(await focused(input));
    if (text) await input.fill(text);
  };
  const worktree = id => page.locator('.wt-top[data-worktree="' + id + '"]');
  await worktree(alpha.id).click();
  const composer = pane(0).getByRole("textbox", { name: "聊天输入框" });
  await composer.fill("不要改变输入和选区");
  await composer.evaluate(el => el.setSelectionRange(2, 6, "backward"));
  await open(0);
  await menu.getByRole("menuitem", { name: /新建聊天/ }).waitFor();
  await press("ArrowDown");
  assert.ok(await focused(menu.getByRole("menuitem", { name: /新建智能体/ })));
  await press("ArrowUp");
  assert.ok(await focused(input));
  const ime = await page.context().newCDPSession(page);
  await ime.send("Input.imeSetComposition", { text: "入", selectionStart: 1, selectionEnd: 1 });
  assert.equal(await input.inputValue(), "入");
  await ime.send("Input.insertText", { text: "入口" });
  await ime.detach();
  assert.equal(await input.inputValue(), "入口");
  await options.first().waitFor();
  await input.dispatchEvent("compositionstart", { data: "入" });
  for (const key of ["ArrowDown", "Enter", "Escape"]) await press(key);
  await input.dispatchEvent("compositionend", { data: "入口" });
  await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await input.dispatchEvent("keydown", { key: "Escape", keyCode: 229 });
  assert.ok(await focused(input));
  assert.equal(await options.first().getAttribute("aria-selected"), "true");
  await press("Escape");
  assert.ok(await focused(composer));
  assert.deepEqual(await composer.evaluate(el => [el.value, el.selectionStart, el.selectionEnd, el.selectionDirection]),
    ["不要改变输入和选区", 2, 6, "backward"]);
  await add(0).focus();
  await press("Enter");
  assert.equal(await input.inputValue(), "");
  await press("Escape");
  assert.ok(await focused(add(0)));
  await open(0);
  await menu.getByRole("menuitem", { name: /打开文件/ }).click();
  await page.getByRole("combobox", { name: "搜索内容" }).waitFor();
  await press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });

  console.log("Checking pane routing, duplicate file names, line targets and explicit creation");
  await press("Control+Shift+d");
  await add(1).waitFor();
  const last = process.argv.includes("--multi-pane") ? 2 : 1;
  if (last === 2) { await press("Alt+Shift+d"); await add(2).waitFor(); }
  await composer.focus();
  await open(last, "入口.ts");
  await press("Escape");
  assert.ok(await focused(composer));
  assert.ok(await pane(0).evaluate(el => el.classList.contains("focused")));
  await open(last);
  await menu.getByRole("menuitem", { name: /新建 Markdown/ }).click();
  await page.getByRole("dialog", { name: "新建 Markdown" }).waitFor();
  await press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await open(0, "src\\入口.ts:2");
  await selected.filter({ hasText: "打开文件" }).waitFor();
  await press("Enter");
  await pane(0).locator(".cm-activeLine").filter({ hasText: "second" }).waitFor();
  await pane(0).locator(".cm-content").focus();
  await page.keyboard.insertText("unsaved ");
  await pane(0).getByTitle("未保存", { exact: true }).first().waitFor();
  await open(last, "lib/入口.ts");
  await options.filter({ hasText: "打开文件" }).click();
  await pane(last).locator(".cm-content").waitFor();
  const tabCount = await page.getByRole("tab").count();
  await open(last, "入口.ts");
  await options.filter({ hasText: "docs/入口.ts" }).waitFor();
  assert.equal(await options.count(), 3);
  assert.match(await selected.innerText(), /lib\/入口.ts/);
  await press("ArrowUp");
  assert.match(await selected.innerText(), /打开文件/);
  await press("ArrowDown");
  await press("ArrowDown");
  assert.match(await selected.innerText(), /窗格 1 .*src\/入口.ts/);
  await press("Enter");
  assert.ok(await pane(0).evaluate(el => el.classList.contains("focused")));
  assert.match(await pane(0).locator(".cm-content").innerText(), /unsaved second/);
  assert.equal(await page.getByRole("tab").count(), tabCount);
  await open(last, "src/入口.ts#L3");
  await selected.filter({ hasText: "切换标签" }).waitFor();
  await press("Enter");
  await pane(0).locator(".cm-activeLine").filter({ hasText: "third" }).waitFor();
  assert.equal(await page.getByRole("tab").count(), tabCount);
  assert.match(await pane(0).locator(".cm-content").innerText(), /unsaved second/);
  await open(last, "src/记录.md");
  await options.filter({ hasText: "新建文件" }).click();
  const dialog = page.getByRole("dialog", { name: "新建文件" });
  assert.equal(await dialog.getByRole("textbox").inputValue(), "src/记录.md");
  assert.ok(!existsSync(join(project, "src/记录.md")));
  await dialog.getByRole("button", { name: "取消" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.ok(!existsSync(join(project, "src/记录.md")));
  assert.equal(await page.getByRole("tab").count(), tabCount);
  await open(last, "src/记录.md");
  await options.filter({ hasText: "新建文件" }).click();
  // Simulate a queued focus change while the modal owns keyboard focus.
  await pane(0).dispatchEvent("focusin");
  assert.ok(await pane(0).evaluate(el => el.classList.contains("focused")));
  await dialog.getByRole("button", { name: "创建文件" }).click();
  await pane(last).getByRole("tab", { name: "记录.md", selected: true }).waitFor();
  await pane(last).locator(".cm-content").waitFor();
  assert.ok(existsSync(join(project, "src/记录.md")));
  await open(last, "src/更新.md");
  await selected.filter({ hasText: "新建文件" }).waitFor();
  await server.executeCommand({ type: "files.create", worktreeId: alpha.id, path: "src/更新.md" });
  await options.filter({ hasText: "打开文件" }).waitFor();
  assert.equal(await selected.count(), 0);
  await press("Enter");
  assert.ok(await focused(input));
  await press("ArrowDown");
  await selected.filter({ hasText: "打开文件" }).waitFor();
  await press("Escape");

  console.log("Checking local-only preview, protected ports and reuse without navigation");
  await open(0);
  for (const invalid of ["javascript:alert(1)", env.FLOW_SERVER_URL, "file:///outside", "../outside.txt"]) {
    await input.fill(invalid);
    await press("Enter");
    assert.equal(await options.count(), 0);
    assert.ok(await focused(input));
  }
  await input.fill(address);
  await selected.filter({ hasText: "打开网址" }).waitFor();
  await press("Escape");
  assert.equal(await page.locator("webview").count(), 0);
  assert.equal(visits, 0);
  await open(0, address);
  await selected.filter({ hasText: "打开网址" }).waitFor();
  await press("Enter");
  await pane(0).getByRole("tab", { name: "隔离预览", selected: true }).waitFor();
  assert.equal(await pane(0).locator("webview").getAttribute("partition"), "flow-preview-" + alpha.id);
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes("source=fixture")), false);
  for (const value of [address, "隔离预览"]) {
    await open(last, value);
    await selected.filter({ hasText: "切换标签" }).waitFor();
    assert.equal(await options.count(), 1);
    await selected.click();
    assert.ok(await pane(0).evaluate(el => el.classList.contains("focused")));
  }
  assert.equal(visits, 1);
  assert.equal(await page.locator("webview").count(), 1);

  console.log("Checking preview titles and addresses after history navigation");
  const bar = pane(0).getByRole("textbox", { name: "网址", exact: true });
  await bar.fill(env.FLOW_SERVER_URL);
  await press("Enter");
  await pane(0).getByRole("alert").filter({ hasText: "不能在预览标签中打开 Flow 自身的服务" }).waitFor();
  const next = address.replace("/preview?", "/preview/next?");
  await bar.fill(next);
  await press("Enter");
  await pane(0).getByRole("tab", { name: "第二页", selected: true }).waitFor();
  await open(last, address);
  await selected.filter({ hasText: "打开网址" }).waitFor();
  await press("Escape");
  assert.equal(visits, 2);
  for (const [button, title, url] of [["网页后退", "隔离预览", address], ["网页前进", "第二页", next]]) {
    await pane(0).getByRole("button", { name: button }).click();
    await pane(0).getByRole("tab", { name: title, selected: true }).waitFor();
    const before = visits;
    await open(last, title);
    await selected.filter({ hasText: "切换标签" }).waitFor();
    await input.fill(url);
    await selected.filter({ hasText: "切换标签" }).waitFor();
    assert.equal(await options.count(), 1);
    await press("Enter");
    assert.ok(await pane(0).evaluate(el => el.classList.contains("focused")));
    assert.equal(await page.locator("webview").count(), 1);
    assert.equal(visits, before);
  }

  console.log("Checking late file listings after switching projects");
  let held;
  const fromAlpha = request => {
    const body = request.postDataJSON();
    return body?.type === "files.list" && body.worktreeId === alpha.id;
  };
  await page.route("**/api/command", route => {
    if (!held && fromAlpha(route.request())) held = route;
    else return route.continue();
  });
  await open(last, "延迟");
  await menu.getByText(/正在读取工作区文件/).waitFor();
  await press("Enter");
  assert.ok(await focused(input));
  await worktree(beta.id).click();
  await open(0, "延迟");
  await menu.getByText(/没有匹配/).waitFor();
  const returned = page.waitForResponse(res => res.url().endsWith("/api/command") && fromAlpha(res.request()));
  await held.continue();
  await (await returned).finished();
  await input.fill("延迟文件");
  await menu.getByText(/没有匹配/).waitFor();
  await input.fill("其他文件");
  await selected.filter({ hasText: "其他文件.md" }).waitFor();
  await press("Enter");
  await pane(0).locator(".cm-content").filter({ hasText: "Beta" }).waitFor();
  assert.deepEqual(errors, []);
  assert.equal(server.store.getSnapshot().agentSessions.length, 0);
  console.log("Flow new tab search passed with " + (last + 1) + " panes");
} finally {
  await app?.close().catch(() => {});
  fixture.closeAllConnections();
  await new Promise(resolve => fixture.close(resolve));
  await server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 180 });
}
