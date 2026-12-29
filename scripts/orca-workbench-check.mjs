// Run after npm run build. Optional single suite: --suite=safety|links|review|cleanup|usage|language.
// Use only the harness's temporary Git repositories, offline agent and recorder PTYs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

const selected = process.argv.find(arg => arg.startsWith("--suite="))?.slice("--suite=".length);
const checks = {
  safety: checkSafety, links: checkLinks, review: checkReview, cleanup: checkCleanup, usage: checkUsage, language: checkLanguage,
};
if (selected && !Object.hasOwn(checks, selected)) throw new Error("Unknown suite " + selected);
for (const [name, run] of Object.entries(checks)) {
  if (selected && name !== selected) continue;
  console.log("Checking workbench " + name);
  await withDesktopHarness({ failureName: "workbench-" + name + "-failure" }, run);
}

// Load the plain editor, then simulate an unavailable lazy syntax bundle
// in this disposable Electron window. The local file service stays online.
async function checkLanguage(ctx) {
  const { app, page, project, importProjectViaPath, press, dialog, search, until } = ctx;
  writeFileSync(join(project, "warmup.txt"), "Start with the plain text editor\n");
  writeFileSync(join(project, "greeting.py"), "print('hello')\n");
  await importProjectViaPath();
  const open = async name => {
    await press("Control+p");
    await search.fill(name);
    await dialog.getByRole("option", { selected: true }).filter({ hasText: name.split(":")[0] }).waitFor();
    await press("Enter");
    await dialog.waitFor({ state: "hidden" });
  };
  await open("warmup.txt");
  const editor = page.locator(".editor-content .cm-content");
  await editor.filter({ hasText: "plain text editor" }).waitFor();
  await app.evaluate(({ BrowserWindow }) => {
    const { session } = BrowserWindow.getAllWindows()[0].webContents;
    globalThis.failedScript = "";
    session.webRequest.onBeforeRequest((details, reply) => {
      const cancel = details.resourceType === "script" && details.url.startsWith("file:") && details.url.includes("/assets/");
      if (cancel) globalThis.failedScript = details.url;
      reply({ cancel });
    });
  });
  try {
    await open("greeting.py:1:8");
    await editor.filter({ hasText: "hello" }).waitFor();
    assert.ok(await app.evaluate(() => Boolean(globalThis.failedScript)));
    await until(async () => editor.evaluate(el => el.cmTile.root.view.state.selection.main.head === 7),
      "Missing syntax support must not affect the requested column");
  } finally {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.session.webRequest.onBeforeRequest(null));
  }
}

async function checkSafety(ctx) {
  const { page, button, press, composer, server, dialog, snapshot, importProjectViaPath,
    project, git, search, until, setExpectedConflict, shot } = ctx;
  const hooks = join(ctx.dir, "empty-hooks");
  mkdirSync(hooks);
  git("config", "core.hooksPath", hooks);
  const readme = join(project, "README.md");
  appendFileSync(readme, "\nFirst staged change\n");
  git("add", "README.md");
  appendFileSync(readme, "First unstaged change\n");
  const head = git("rev-parse", "HEAD").toString();
  const indexBlob = git("rev-parse", ":README.md").toString();
  writeFileSync(join(project, "src/my file.ts"), "one\ntwo\nthree\nexport const sample = 1;\n");
  await importProjectViaPath();
  const { session } = await server.executeCommand({
    type: "session.create", providerId: "mock", surface: "chat", title: "交叉验证", worktreeId: snapshot().worktrees[0].id,
  });
  await page.getByRole("tab", { name: session.title, exact: true }).click();
  await page.locator(".context-provider").filter({ hasText: "Mock" }).first().waitFor();
  const sent = [];
  const mentions = page.getByRole("listbox", { name: "引用工作区文件" });
  const input = () => composer.evaluate(el => el.value ?? el.innerText);
  const command = req => req.method() === "POST" && req.url().endsWith("/api/command") ? req.postDataJSON() : {};
  page.on("request", req => { if (command(req).type === "session.send") sent.push(command(req)); });
  const hold = async (matching, action) => {
    const gate = Promise.withResolvers();
    let intercepted = false;
    const handle = async route => {
      if (matching(command(route.request()))) {
        intercepted = true;
        await gate.promise;
      }
      await route.continue().catch(() => {});
    };
    await page.route("**/api/command", handle);
    try { await action(() => until(() => intercepted, "Expected command did not reach the test gate")); }
    finally { gate.resolve(); await page.unroute("**/api/command", handle); }
  };

  console.log("Checking keyboard selection while file list is loading");
  const pending = "核对 @queue";
  await hold(c => c.type === "files.list", async wait => {
    await composer.fill(pending);
    await wait();
    await mentions.getByText(/正在查找/).waitFor();
    for (const key of ["Enter", "Tab", "Control+Enter"]) {
      await press(key);
      assert.equal(await input(), pending);
      assert.equal(await composer.evaluate(e => e === document.activeElement), true);
    }
    await press("Shift+Enter");
    assert.match(await input(), /\n/);
    await composer.fill(pending);
    await press("Escape");
    await mentions.waitFor({ state: "hidden" });
    assert.equal(await input(), pending);
    await composer.fill("核对 @src/queue");
  });
  await mentions.getByRole("option").filter({ hasText: "src/queue.ts" }).first().waitFor();
  await press("Enter");
  assert.equal((await input()).trim(), "核对 @src/queue.ts");
  await composer.fill("查看 @src/my file.ts:4:9");
  await mentions.getByRole("option").filter({ hasText: "src/my file.ts" }).waitFor();
  await press("Enter");
  assert.equal((await input()).trim(), '查看 @"src/my file.ts":4:9');
  await composer.fill("邮箱 demo@example.invalid");
  await mentions.waitFor({ state: "hidden" });
  await composer.fill("输入法组合");
  await composer.evaluate(el => {
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", code: "Enter", isComposing: true }));
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });
  assert.equal(await input(), "输入法组合");
  assert.deepEqual(sent, []);
  assert.equal(server.store.listSessionMessages(session.id).filter(m => m.role === "user").length, 0);

  console.log("Checking cancellation while opening a file");
  await press("Control+p");
  await search.fill("src/index.ts:1:5");
  await dialog.getByRole("option", { selected: true }).filter({ hasText: "src/index.ts" }).waitFor();
  await hold(c => c.type === "files.checkOpen" && c.path === "src/index.ts", async wait => {
    await press("Enter");
    await wait();
    await press("Escape");
    await dialog.waitFor({ state: "hidden" });
  });
  await press("Control+Shift+e");
  const folder = page.locator('.inspector .tree-entry button[title="src"]').first();
  const queue = page.locator('.inspector .tree-entry button[title="src/queue.ts"]').first();
  await folder.waitFor();
  if (!await queue.isVisible()) await folder.click();
  await queue.waitFor();
  const outside = join(project, "src", "generated-outside.ts");
  const renamed = join(project, "src", "generated-renamed.ts");
  const row = path => page.locator('.inspector .tree-entry button[title="src/' + path + '"]').first();
  const start = performance.now();
  writeFileSync(outside, "export const external = true;\n");
  await row("generated-outside.ts").waitFor({ timeout: 6000 });
  console.log("External creation visible in", Math.round(performance.now() - start), "ms");
  assert.equal(await page.getByRole("tab", { name: /index\.ts/ }).count(), 0);
  await press("Control+p");
  await search.fill("generated-outside.ts");
  await dialog.getByRole("option", { selected: true }).filter({ hasText: "generated-outside.ts" }).waitFor();
  setExpectedConflict(true);
  renameSync(outside, renamed);
  await press("Enter");
  await button("重试", dialog).waitFor();
  assert.equal(await search.inputValue(), "generated-outside.ts");
  assert.equal(await page.getByRole("tab", { name: /generated-outside/ }).count(), 0);
  await shot("workspace-missing-file");
  await search.fill("generated-renamed.ts");
  await dialog.getByRole("option", { selected: true }).filter({ hasText: "generated-renamed.ts" }).waitFor();
  await press("Enter");
  await page.locator(".editor-content .cm-content:focus").waitFor();
  await row("generated-renamed.ts").waitFor();
  assert.equal(await row("generated-outside.ts").count(), 0);
  assert.equal(await page.getByRole("tab", { name: /index\.ts/ }).count(), 0);

  console.log("Checking stale git revision with unchanged MM status and restoring commit message");
  await press("Control+Shift+g");
  const message = dialog.getByLabel("提交说明");
  const openCommit = async () => {
    await button("暂存与提交").click();
    await dialog.getByText("已暂存 · 1", { exact: true }).waitFor({ timeout: 15000 });
  };
  await openCommit();
  const draft = "保留这份提交说明";
  await message.fill(draft);
  await press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await openCommit();
  assert.equal(await message.inputValue(), draft);
  const before = git("status", "--short", "--", "README.md").toString();
  assert.match(before, /^MM/);
  appendFileSync(readme, "Later unstaged change\n");
  assert.equal(git("status", "--short", "--", "README.md").toString(), before);
  await dialog.getByRole("button", { name: /提交到本地/ }).click();
  await dialog.getByRole("alert").filter({ hasText: /变化|刷新|重新核对/ }).waitFor({ timeout: 15000 });
  assert.equal(git("rev-parse", "HEAD").toString(), head);
  assert.equal(git("rev-parse", ":README.md").toString(), indexBlob);
  assert.equal(await message.inputValue(), draft);
  await shot("workspace-stale-commit");
  await press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await openCommit();
  assert.equal(await message.inputValue(), draft);
  await press("Escape");
  setExpectedConflict(false);
  await dialog.waitFor({ state: "hidden" });

  // The stale commit must have retained this draft. Completing it later
  // clears just this worktree, even when a sibling now has a staged file.
  const main = snapshot().worktrees.find(w => w.isMainCheckout);
  const { worktree: sibling } = await server.executeCommand({
    type: "worktree.create", projectId: main.projectId, name: "another-draft",
  });
  const location = relative(ctx.dir, sibling.path);
  assert(location && !location.startsWith("..") && !isAbsolute(location));
  const otherGit = (...args) => execFileSync("git", args, { cwd: sibling.path, windowsHide: true, stdio: "pipe", encoding: "utf8" });
  const otherHead = otherGit("rev-parse", "HEAD");
  writeFileSync(join(sibling.path, "second.md"), "An isolated staged file\n");
  otherGit("add", "second.md");
  const visit = async (tree, staged) => {
    const row = page.locator('.wt-top[data-worktree="' + tree.id + '"]');
    await row.click();
    await until(async () => await row.getAttribute("aria-current") === "page", "Worktree did not activate");
    if (!await button("暂存与提交").isVisible()) await press("Control+Shift+g");
    await button("暂存与提交").click();
    await dialog.getByText("已暂存 · " + staged, { exact: true }).waitFor({ timeout: 15000 });
    return message.inputValue();
  };
  const close = async () => {
    await press("Escape");
    await dialog.waitFor({ state: "hidden" });
  };
  const otherDraft = "另一工作树的提交";
  assert.equal(await visit(sibling, 1), "");
  await message.fill(otherDraft);
  await close();
  assert.equal(await visit(main, 1), draft);
  await dialog.getByRole("button", { name: /提交到本地/ }).click();
  await dialog.waitFor({ state: "hidden", timeout: 15000 });
  assert.equal(git("log", "-1", "--format=%s").toString().trim(), draft);
  assert.equal(await visit(main, 0), "");
  await close();
  assert.equal(await visit(sibling, 1), otherDraft);
  assert.equal(otherGit("rev-parse", "HEAD"), otherHead);
  await message.fill("");
  await close();
  assert.equal(await visit(sibling, 1), "");
  await close();
  assert.deepEqual(sent, []);
  console.log("Workspace cross-surface safety checks passed");
}

async function checkLinks(ctx) {
  const { page, project, notes, importProjectViaPath, server, snapshot, composer, search, dialog, until, press, button } = ctx;
  mkdirSync(join(project, "test"));
  writeFileSync(join(project, "test", "queue.ts"), "export const a = 1;\n");
  mkdirSync(join(notes, "src"));
  writeFileSync(join(notes, "src", "queue.ts"), "export const b = 1;\n");
  writeFileSync(join(notes, "foreign.ts"), "export const c = 1;\n");
  await importProjectViaPath();
  const chat = async (wt, title) => {
    const { session } = await server.executeCommand({
      type: "session.create", providerId: "mock", surface: "chat", title, worktreeId: wt.id, policy: "plan_readonly",
    });
    const tab = page.getByRole("tab", { name: title, exact: true });
    await tab.click();
    await page.locator(".context-provider").filter({ hasText: "Mock" }).first().waitFor();
    return { session, tab };
  };
  const first = await chat(snapshot().worktrees[0], "链接测试");
  const editor = page.locator(".editor-content .cm-content:focus");
  const caret = () => editor.evaluate(el => {
    const { doc, selection } = el.cmTile.root.view.state;
    const pos = selection.main.head;
    const line = doc.lineAt(pos);
    return [line.number, pos - line.from + 1];
  });
  const markdown = "[链接冒号](src/queue.ts:4:9) [片段定位](src/queue.ts#L4C9) [只跳行](src/queue.ts:4)";
  await composer.fill(markdown);
  await button("发送").click();
  await button("链接冒号").waitFor();
  await page.locator(".live-turn").waitFor({ state: "hidden" });
  for (const [label, column] of [["链接冒号", 9], ["只跳行", 1], ["片段定位", 9]]) {
    await button(label).click();
    await editor.waitFor();
    await until(async () => {
      const [line, col] = await caret();
      return line === 4 && col === column;
    }, "Incorrect editor position for " + label);
    await first.tab.click();
  }

  const open = async path => {
    await press("Control+p");
    await search.fill(path);
    await dialog.getByRole("option").filter({ hasText: path }).first().click();
    await editor.waitFor();
    await first.tab.click();
  };
  const list = page.getByRole("listbox", { name: "引用工作区文件" });
  const choices = list.getByRole("option");
  const suggest = async query => {
    await composer.fill("检查 @" + query);
    await choices.first().waitFor();
    const names = await choices.allInnerTexts();
    await composer.fill("");
    await list.waitFor({ state: "hidden" });
    return names;
  };
  for (const path of ["test/queue.ts", "src/queue.ts"]) {
    await open(path);
    assert.equal((await suggest("queue"))[0], path);
  }
  const src = await suggest("src/");
  assert.ok(src.length > 0 && src.every(path => path.startsWith("src/")));
  const other = (await server.executeCommand({ type: "project.import", repoPath: notes })).mainWorktree;
  await page.locator('[data-worktree="' + other.id + '"]').click();
  const second = await chat(other, "第二项目");
  const names = await suggest("");
  assert.ok(names.includes("foreign.ts") && !names.includes("test/queue.ts"));
  assert.ok(names.some(path => path.startsWith("src/") && path.includes("进入目录")));
  const messages = ({ session }) => server.store.listSessionMessages(session.id).filter(m => m.role === "user").map(m => m.content);
  assert.deepEqual(messages(first), [markdown]);
  assert.deepEqual(messages(second), []);
  console.log("Markdown columns, directory suggestions and per-worktree recent files passed");
}

async function checkReview(ctx) {
  const { app, page, project, git, server, press, dialog, button, importProjectViaPath, shot, until, snapshot } = ctx;
  page.setDefaultTimeout(12000);
  const path = "src/multiple.ts";
  const rows = Array.from({ length: 92 }, (_, i) => "export const row" + i + " = " + i + ";\n");
  writeFileSync(join(project, path), rows.join(""));
  git("add", path);
  git("commit", "-m", "Prepare multi-change diff");
  rows[2] = "export const row2 = 777;\n";
  rows[80] = "export const row80 = 999;\n";
  writeFileSync(join(project, path), rows.join(""));
  mkdirSync(join(project, "other"));
  for (let i = 0; i < 98; i++) writeFileSync(join(project, "other", "item" + i + ".ts"), "export {};\n");
  writeFileSync(join(project, "other", "multiple.ts"), "export {};\n");

  // No shell interprets these bytes. A real PTY connects to a raw recorder.
  const create = server.ptys.createSession.bind(server.ptys);
  const program = [
    "process.stdin.setRawMode(true);",
    "process.stdin.on('data', data => process.stdout.write(data.toString('hex')));",
    "console.log('READY');",
  ].join("\n");
  server.ptys.createSession = args => create({ ...args, terminalShell: { id: "cmd", file: process.execPath, args: ["-e", program] } });
  const write = server.ptys.write.bind(server.ptys);
  const writes = [];
  server.ptys.write = (id, text) => {
    if (!["\x1b[?1;2c", "\x1b[I", "\x1b[O"].includes(text)) writes.push([id, text]);
    write(id, text);
  };
  page.on("response", async response => {
    if (response.status() >= 400 && response.url().endsWith("/api/command"))
      console.log(response.request().postDataJSON().type, await response.text().catch(() => "Response unavailable"));
  });
  await importProjectViaPath();
  await press("Control+Shift+g");
  const filter = page.getByLabel("筛选变更路径");
  await filter.waitFor();
  const changed = page.locator(".change-list [title]");
  await until(async () => await changed.count() === 100, "Wrong number of changed files", 15000);
  await filter.fill("src/multiple.ts");
  await until(async () => await changed.count() === 1, "Filter should distinguish same name in two directories");
  await page.locator('.change-list [title="src/multiple.ts"]').click();
  await button("对照与评审").click();
  await button("下一处改动").waitFor();
  const active = page.locator('.patch-header[aria-current="step"]');
  const one = await active.innerText();
  assert(await button("上一处改动").isDisabled());
  await button("下一处改动").click();
  const two = await active.innerText();
  assert.notEqual(two, one);
  await button("并排对照").click();
  assert.equal(await active.innerText(), two);
  assert(await button("下一处改动").isDisabled());
  await button("上一处改动").click();
  assert.equal(await active.innerText(), one);
  await shot("workbench-diff-navigation");
  const diffTab = page.getByRole("tab", { name: /multiple\.ts/ }).first();
  await diffTab.click({ button: "right" });
  await page.getByText("移至只读评审窗口", { exact: true }).click();
  await page.getByText(/正在独立窗口只读评审/).first().waitFor();
  const detached = () => app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith("flow-review:"));
    if (!w) return;
    const p = w.webContents.getLastWebPreferences();
    return { title: w.getTitle(), windows: BrowserWindow.getAllWindows().length,
      isolated: p.sandbox && p.contextIsolation && !p.nodeIntegration && !p.javascript && !p.preload };
  });
  await until(async () => (await detached())?.title?.includes("multiple.ts"), "Snapshot did not load");
  const before = await detached();
  assert.equal(before.windows, 2);
  assert.equal(before.isolated, true);
  await shot("workbench-detached-review");
  assert.equal(await page.locator(".patch-view:visible").count(), 0);

  const wt = snapshot().worktrees[0];
  await press("Control+t");
  await page.locator(".terminal-pane .xterm-helper-textarea").first().waitFor({ state: "attached" });
  const terminals = () => server.ptys.listSessions().filter(t => t.status === "running");
  const original = terminals()[0];
  await until(() => server.ptys.getScrollback(original.id).includes("READY"), "First PTY not ready");
  await button("新终端快捷命令").click();
  await button("新建快捷命令").click();
  await dialog.getByLabel("名称", { exact: true }).fill("验证默认填入");
  await dialog.getByRole("textbox", { name: "命令", exact: true }).fill("npm test");
  await dialog.getByRole("checkbox", { name: /追加回车/ }).check();
  await button("保存", dialog).click();
  await button("新终端中填入", dialog).click();
  await dialog.waitFor({ state: "hidden", timeout: 18000 });
  const second = terminals().find(t => t.id !== original.id);
  assert.equal(terminals().length, 2);
  assert.equal(second.worktreeId, wt.id);
  assert.equal(second.linkedAgentSessionId, undefined);
  await until(() => server.ptys.getScrollback(second.id).includes(Buffer.from("npm test").toString("hex")),
    "No command text in the new PTY");
  assert.deepEqual(writes, [[second.id, "npm test"]]);
  await button("本地运行时与终端").click();
  await page.getByRole("menuitem", { name: new RegExp(original.id.slice(0, 8)) }).waitFor();
  await page.getByRole("menuitem", { name: new RegExp(second.id.slice(0, 8)) }).waitFor();
  // The review window may be first in Electron’s window list. Capture the workbench explicitly.
  await page.screenshot({ path: join(ctx.output, "workbench-terminal-resources.png"), timeout: 8000 });
  await press("Escape");
  assert.deepEqual(await detached(), before);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w =>
    w.webContents.getURL().startsWith("flow-review:")).close());
  await until(async () => !await detached(), "Detached window not closed");
  await diffTab.click();
  await button("下一处改动").waitFor();
  assert.equal(await active.innerText(), one);
  assert.equal(terminals().length, 2);
  assert.deepEqual(writes, [[second.id, "npm test"]]);
  assert.equal(git("diff", "--cached", "--name-only").length, 0);
  // Identical labels in two projects must still select the exact existing PTY.
  const other = (await server.executeCommand({ type: "project.import", repoPath: ctx.notes })).mainWorktree;
  const { terminal: third } = await server.executeCommand({
    type: "terminal.create", worktreeId: other.id, title: second.title,
  });
  assert.equal(third.title, second.title);
  await until(() => server.ptys.getScrollback(third.id).includes("READY"), "Third PTY not ready");
  for (const target of [third, second]) {
    await button("本地运行时与终端").click();
    await page.getByRole("menuitem", { name: new RegExp("#" + target.id.slice(0, 8)) }).click();
    await page.waitForFunction(({ worktreeId, id }) => {
      const layout = JSON.parse(localStorage.getItem("flow.workbench.v1"))?.state.layouts[worktreeId];
      return localStorage.getItem("flow.selected") === worktreeId && layout?.groups[layout.focused].active === id;
    }, { worktreeId: target.worktreeId, id: target.id });
    await page.getByRole("tab", { name: target.title, selected: true, exact: true }).waitFor();
    assert.equal(terminals().length, 3);
    assert.deepEqual(writes, [[second.id, "npm test"]]);
  }
  console.log("100 paths, diff navigation, isolated review, new terminal and cross-project PTY jumps passed");
}

async function checkCleanup(ctx) {
  const { page, server, dir, git, importProjectViaPath, snapshot, button, press, shot, resize, until } = ctx;
  await importProjectViaPath();
  const main = snapshot().worktrees[0];
  const add = async name => {
    const { worktree } = await server.executeCommand({ type: "worktree.create", projectId: main.projectId, name });
    const relativePath = relative(dir, worktree.path);
    assert(!isAbsolute(relativePath) && !relativePath.startsWith(".."));
    return worktree;
  };
  const clean = await add("ready-to-review");
  const dirty = await add("retain-edits");
  writeFileSync(join(dirty.path, "local.txt"), "local edits");
  const current = page.locator('.wt-top[data-worktree="' + main.id + '"]');
  await current.click();
  await press("Control+Shift+g");
  await page.getByRole("button", { name: /工作树与合并/ }).first().click();
  await button("清理预览").click();
  const panel = page.locator(".cleanup-preview");
  const rows = panel.getByRole("listitem");
  const row = tree => rows.filter({ hasText: tree.branch + " ·" });
  await until(async () => await rows.count() === 3, "Missing worktrees in cleanup preview", 30_000);
  assert.match(await row(main).innerText(), /主工作树/);
  assert.match(await row(clean).innerText(), /保留.*|未推送|无法确认/);
  assert.match(await row(dirty).innerText(), /未提交|未跟踪/);
  assert.equal(await panel.getByRole("checkbox").count(), 0);
  assert.equal(await panel.getByRole("button", { name: /删除|移除|清理/ }).count(), 0);
  await shot("cleanup-preview-offline");
  // Simulate a local remote-tracking ref. There is no remote and no fetch/push.
  git("update-ref", "refs/remotes/example/verified", "HEAD");
  await button("重新核对", panel).click();
  await until(async () => (await panel.innerText()).includes("example/verified"),
    "A remote-tracking reference was not reflected after refresh", 30_000);
  assert.match(await row(clean).innerText(), /可复核/);
  assert.match(await row(dirty).innerText(), /未提交|未跟踪/);
  await resize(845, 620);
  await shot("cleanup-preview-compact");
  writeFileSync(join(clean.path, "new.txt"), "local changes");
  await button("重新核对", panel).click();
  await until(async () => await row(clean).count() === 1 && /未提交|未跟踪/.test(await row(clean).innerText()),
    "New local changes did not block cleanup", 30_000);
  await button("返回评审", panel).click();
  assert.equal(snapshot().worktrees.length, 3);
  assert(existsSync(join(dirty.path, "local.txt")) && existsSync(join(clean.path, "new.txt")));
  console.log("Cleanup remained read-only and rechecked local edits and remote-tracking evidence");
}

async function checkUsage(ctx) {
  const { page, server, button, importProjectViaPath, notes, snapshot, press, shot, resize, until } = ctx;
  await importProjectViaPath();
  const main = snapshot().worktrees[0];
  const other = (await server.executeCommand({ type: "project.import", repoPath: notes })).mainWorktree;
  const now = new Date();
  const earlier = new Date(now);
  earlier.setDate(now.getDate() - 2);
  let serial = 0;
  const session = (wt, id, providerId = "codex") => {
    const record = { id, worktreeId: wt.id, projectId: wt.projectId, title: "离线样本 " + id,
      providerId, surface: "chat", policy: "plan_readonly", status: "idle",
      createdAt: earlier.toISOString(), updatedAt: now.toISOString() };
    server.store.insertAgentSession(record);
    return id;
  };
  const seed = (sessionId, date, content) => server.store.insertSessionMessage({
    id: "sample-" + (++serial), sessionId, role: "assistant", source: "chat", status: "completed",
    createdAt: date.toISOString(), toolEvents: [], content, durationMs: 1500,
  });
  const a = session(main, "sample-A");
  seed(a, earlier, "AB");
  seed(a, now, "123");
  seed(session(other, "sample-B"), now, "4567");
  seed(session(other, "sample-M", "mock"), now, "this is excluded");
  await page.locator('.wt-top[data-worktree="' + main.id + '"]').click();
  await button("本机智能体").click();
  await page.getByRole("menuitem", { name: "本地用量历史" }).click();
  const modal = page.getByRole("dialog", { name: "本地用量历史" });
  const totals = modal.getByRole("status");
  await until(async () => /合计 1 个会话.*2 轮.*5 字符/.test(await totals.innerText()), "Project totals do not match");
  await modal.getByRole("combobox").selectOption("");
  await until(async () => /合计 2 个会话.*3 轮.*9 字符/.test(await totals.innerText()), "Combined totals do not match");
  assert.match(await modal.innerText(), /费用估算未知/);
  assert.equal(await modal.locator("section").count(), 2);
  await shot("local-usage-day");
  await button("按会话汇总", modal).click();
  assert.equal(await modal.locator("section").count(), 1);
  assert.equal(await modal.locator("section button").count(), 2);
  assert.equal(await modal.getByText(/sample-M/).count(), 0);
  await resize(815, 570);
  await shot("local-usage-session-compact");
  assert.equal(await modal.evaluate(e => e.scrollWidth <= e.clientWidth + 1), true);
  await modal.getByLabel("开始日期").fill("2020-01-01");
  await modal.getByRole("alert").waitFor();
  await button("近 7 天", modal).click();
  await modal.locator("section button").first().waitFor();
  await press("Escape");
  await modal.waitFor({ state: "hidden" });
  console.log("Verified two local calendar days, deduplication, aggregate counts and range validation");
}
