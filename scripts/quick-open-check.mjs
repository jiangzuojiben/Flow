import assert from "node:assert/strict";
import { join } from "node:path";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

// Run after npm run build. The fixture contains src/queue.ts, src/index.ts and README.md.
await withDesktopHarness({ failureName: "quick-open-failure" }, async ctx => {
  const { page, project, importProjectViaPath, press, search, dialog, until, shot, resize, button } = ctx;
  await importProjectViaPath();
  const editor = page.locator(".editor-content .cm-content:focus");
  const selected = page.getByRole("option", { selected: true });
  const caret = () => editor.evaluate(el => {
    const { doc, selection } = el.cmTile.root.view.state;
    const pos = selection.main.head;
    const line = doc.lineAt(pos);
    return [line.number, pos - line.from + 1];
  });
  const jump = async (query, line, column, entry = "Control+p") => {
    if (entry === "menu") {
      await button("新标签页").click();
      await page.getByLabel("搜索标签、文件或网址").fill(query);
    } else {
      await press(entry);
      await search.fill(query);
    }
    await selected.filter({ hasText: "queue.ts" }).waitFor();
    if (query.endsWith(":4:9") && entry === "Control+p") await shot("quick-after");
    await press("Enter");
    await editor.waitFor();
    await until(async () => String(await caret()) === String([line, column]), "Wrong caret for " + query);
    assert.equal(await page.getByRole("tab", { name: /queue.ts/ }).count(), 1);
    console.log(entry, query.replace(project, "<root>"), await caret());
  };

  await jump("src/queue.ts:4:9", 4, 9);
  await jump("src/queue.ts:4", 4, 1);
  await jump("src/queue.ts:4:9:", 4, 9);
  await jump(join(project, "src", "queue.ts") + ":4", 4, 1);
  await jump("src/queue.ts#L4C9", 4, 9);
  await press("Control+Home");
  await jump("src/queue.ts(4,9)", 4, 9);
  await jump("src/queue.ts#L3-L5", 3, 1);
  await jump("src/queue.ts:4:9-6", 4, 9);
  await page.keyboard.insertText("unsaved");
  await jump("src/queue.ts:5:3", 5, 3, "Control+k");
  await jump("src/queue.ts(3,8)", 3, 8, "menu");
  assert.ok((await editor.innerText()).includes("unsaved"));

  await resize(810, 560);
  await press("Control+p");
  await selected.filter({ hasText: "queue.ts" }).waitFor();
  assert.match(await selected.innerText(), /最近/);
  // Wake the hidden compositor before capturing the compact layout.
  await ctx.app.evaluate(async ({ BrowserWindow }) => {
    await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
  });
  await shot("quick-recent");
  await search.fill(join(project + "-outside", "src", "queue.ts") + ":4:9");
  await dialog.getByText("请输入当前工作区内的文件路径").waitFor();
  assert.equal(await search.getAttribute("aria-activedescendant"), null);
  await press("Enter");
  await search.waitFor();
  await press("Escape");
  await editor.waitFor();
  assert.deepEqual(await caret(), [3, 8]);

  // Let history insert a result above a file the user has already selected.
  const { session } = await ctx.server.executeCommand({
    type: "session.create", providerId: "mock", surface: "chat", title: "离线记录", worktreeId: ctx.snapshot().worktrees[0].id,
  });
  await page.getByRole("tab", { name: "离线记录" }).waitFor();
  ctx.server.store.insertSessionMessage({
    id: "m1", sessionId: session.id, role: "user", source: "chat", status: "completed",
    createdAt: new Date().toISOString(), toolEvents: [], content: "历史消息中的 queue.ts",
  }, []);
  const gate = Promise.withResolvers();
  await page.route("**/api/command", async route => {
    if (route.request().method() === "POST" && route.request().postDataJSON().type === "messages.search") {
      await gate.promise;
    }
    await route.continue();
  });
  try {
    await press("Control+k");
    await search.fill("queue.ts");
    await selected.filter({ hasText: "src/queue.ts" }).waitFor();
    await press("ArrowDown");
  } finally {
    gate.resolve();
  }
  await dialog.getByText(/历史消息中的/).waitFor();
  assert.match(await selected.innerText(), /src\/queue.ts/);
  await press("Enter");
  await editor.waitFor();
  assert.ok((await editor.innerText()).includes("unsaved"));
});
