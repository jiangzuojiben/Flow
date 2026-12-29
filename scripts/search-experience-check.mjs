// Run after building the desktop and server. Only the isolated fixture and Mock provider are used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

await withDesktopHarness({ failureName: "search-experience-failure" }, async ctx => {
  const { page, server, search, press, button, count, until, dialog, importProjectViaPath, snapshot, notes } = ctx;
  const git = (...args) => execFileSync("git", args, { cwd: notes, windowsHide: true, stdio: "pipe" });
  git("init", "-b", "main");
  git("-c", "user.name=Flow checks", "-c", "user.email=flow@example.invalid", "-c", "commit.gpgSign=false",
    "commit", "--allow-empty", "-m", "Second main branch");
  writeFileSync(join(ctx.project, "literal#section.ts"), "export const heading = 1;\n");
  await importProjectViaPath();
  const local = snapshot().worktrees[0];
  const other = await server.executeCommand({ type: "project.import", name: "文档", repoPath: notes });
  const session = async (wt, title) => (await server.executeCommand({
    type: "session.create", providerId: "mock", surface: "chat", title, worktreeId: wt.id,
  })).session;
  const foreign = await session(other.mainWorktree, "另一会话");
  const chat = await session(local, "本地会话");
  await page.getByRole("tab", { name: "本地会话" }).waitFor();
  const add = (owner, n, content) => server.store.insertSessionMessage({
    id: "search-" + owner.id + "-" + n, sessionId: owner.id, role: "user", source: "chat", status: "completed",
    createdAt: new Date(1700000000000 + n * 1000).toISOString(), toolEvents: [], content,
  }, []);
  for (let i = 1; i <= 55; i++) add(chat, i, "翻页样本【" + i + "】");
  add(chat, 60, "范围样本甲");
  add(foreign, 61, "范围样本乙");

  const rows = page.locator("#search-list [role=option]");
  const palette = async text => { await press("Control+k"); await search.fill(text); };
  await palette("翻页样本");
  const more = rows.filter({ hasText: "加载更早的历史消息" });
  await more.waitFor();
  await count(rows.locator("mark"), 40);
  add(chat, 62, "翻页样本【56】");
  await more.click();
  await count(rows.locator("mark"), 55);
  assert.equal(new Set(await rows.locator("mark").evaluateAll(nodes => nodes.map(n => n.parentElement.textContent))).size, 55);
  await rows.filter({ hasText: "翻页样本【1】" }).click();
  await page.locator('.timeline .found[data-message="search-' + chat.id + '-1"]').waitFor();
  await button("返回搜索结果").click();
  await count(rows.locator("mark"), 55);
  assert.match(await page.locator('#search-list [aria-selected="true"]').innerText(), /翻页样本【1】/);
  await press("Escape");

  await button("会话中心").click();
  const filter = page.getByLabel("按项目筛选会话");
  await filter.selectOption(local.projectId);
  const centerQuery = page.getByLabel("搜索会话", { exact: true });
  await centerQuery.fill("范围样本");
  await button("在当前范围搜历史").click();
  await count(rows.locator("mark"), 1);
  assert.match(await rows.first().innerText(), /样本甲/);
  await search.press("F6");
  await page.getByRole("menuitem", { name: "全部项目", exact: true }).click();
  await count(rows.locator("mark"), 2);
  await press("Escape");
  assert.equal(await filter.inputValue(), local.projectId);
  assert.equal(await centerQuery.inputValue(), "范围样本");
  await press("Escape");
  console.log("55 distinct messages despite insertion, earliest match, back-navigation and project scope passed");

  const range = async name => {
    await search.press("F6");
    await page.getByRole("menuitem", { name, exact: true }).click();
  };
  await palette("main");
  await button("工作区", dialog).click();
  await count(rows, 2);
  await range("文档");
  await count(rows, 1);
  assert.match(await rows.first().innerText(), /文档/);
  await button("文件", dialog).click();
  await search.fill("src/queue.ts");
  await dialog.getByText(/文件仅搜索当前工作区/).waitFor();
  await count(rows, 0);
  await range("全部项目");
  await rows.filter({ hasText: "queue.ts" }).first().waitFor();
  await button("工作区", dialog).click();
  await search.fill("main");
  await count(rows, 2);
  await press("Escape");

  await palette("设置");
  assert.match(await rows.nth(0).innerText(), /外观/);
  assert.match(await rows.nth(1).innerText(), /键盘快捷键/);
  await search.fill("Codex");
  assert.ok((await rows.allTextContents()).slice(0, 3).some(s => /Codex.*设置/i.test(s)));
  for (const text of ["外观", "键盘快捷键", "源代码管理", "工作区看板", "会话中心", "资源管理器", "本地服务", "测试与 PR", "运行时事件", "主题"]) {
    await search.fill(text);
    const expected = text === "主题" ? "外观" : text;
    assert.ok((await rows.allTextContents()).slice(0, 3).some(label => label.includes(expected)), text);
  }
  await press("Enter");
  await dialog.getByRole("heading", { name: "外观", exact: true }).waitFor();
  await button("关闭设置").click();

  await palette("#nextJob");
  await rows.filter({ hasText: "src/queue.ts:3:17" }).waitFor();
  await press("Enter");
  const editor = page.locator(".editor-content .cm-content:focus");
  await editor.waitFor();
  await until(() => editor.evaluate(el => {
    const { doc, selection } = el.cmTile.root.view.state;
    const line = doc.lineAt(selection.main.head);
    return line.number === 3 && selection.main.head - line.from === 16;
  }), "nextJob was not selected at its definition");
  await press("Control+p");
  await search.fill("literal#section.ts");
  await rows.filter({ hasText: "literal#section.ts" }).first().waitFor();
  await press("Enter");
  await until(async () => (await editor.innerText()).includes("heading = 1"), "Hash in a literal file name");
  console.log("Two main branches, file isolation, ten commands, provider settings, #nextJob and literal # passed");
});
