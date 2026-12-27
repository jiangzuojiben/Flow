import assert from "node:assert/strict";

// Uses only the temporary project's index.ts and queue.ts in desktop-check.
export async function checkContentSearch(page, shot) {
  const panel = page.getByLabel("右侧边栏", { exact: true });
  const query = panel.getByLabel("搜索文件内容");
  const button = name => panel.getByRole("button", { name, exact: true });
  const results = panel.locator(".search-file");
  const rows = results.locator(".match-row");
  const expectCount = async (hits, files) => {
    await panel.getByText(hits + " 个匹配项 · " + files + " 个文件", { exact: true }).waitFor();
    assert.equal(await results.count(), files);
    assert.equal(await rows.count(), hits);
  };
  await page.waitForFunction(() => getSelection()?.toString() === "newValue");
  // A fresh disk query still reports the original column. The editor must
  // track the hit through a local edit instead of selecting the new prefix.
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.insertText("LOCAL_EDIT ");
  await page.locator(".modified").waitFor();
  await button("清空搜索").click();
  await query.fill("newValue");
  await expectCount(1, 1);
  await rows.first().click();
  await page.locator(".cm-content:focus").waitFor();
  assert.equal(await page.evaluate(() => getSelection()?.toString()), "newValue");
  await page.keyboard.press("Control+z");
  await page.locator(".modified").waitFor({ state: "hidden" });
  await query.fill("EXPORT");
  await expectCount(4, 2);
  const group = results.getByTitle("src/index.ts", { exact: true });
  await group.click();
  assert.equal(await rows.count(), 2);
  await group.click();
  await button("区分大小写").click();
  await expectCount(0, 0);
  await button("区分大小写").click();
  await query.fill("job");
  await expectCount(6, 1);
  await button("全词匹配").click();
  await expectCount(2, 1);
  await button("使用正则表达式").click();
  await query.fill("[");
  await panel.getByRole("alert").filter({ hasText: "正则表达式无效" }).waitFor();
  assert.equal(await query.getAttribute("aria-invalid"), "true");
  assert.equal(await rows.count(), 0);
  await query.fill("exp.rt");
  await expectCount(4, 2);
  assert.equal(await panel.getByRole("alert").count(), 0);
  await button("筛选搜索路径").click();
  await panel.getByLabel("包含路径").fill("src/**/*.ts");
  await panel.getByLabel("排除路径").fill("**/queue.ts");
  await expectCount(2, 1);
  assert.deepEqual(await rows.locator("mark").allTextContents(), ["export", "export"]);
  await shot("content-search");
  await button("筛选搜索路径").click();
  await button("包含 src/**/*.ts · 排除 **/queue.ts").click();
  await panel.getByLabel("排除路径").fill("");
  await panel.getByLabel("包含路径").fill("src/queue.ts");
  await expectCount(2, 1);
  await results.getByTitle("src/queue.ts", { exact: true }).waitFor();
  await query.fill("string");
  await rows.first().locator("mark").filter({ hasText: "string" }).waitFor();
  await expectCount(2, 1);
  for (const [index, before] of [[1, "title: "], [0, "id: "]]) {
    await rows.nth(index).click();
    await page.waitForFunction(prefix => {
      const selection = getSelection();
      if (selection?.toString() !== "string") return false;
      const line = selection.anchorNode.parentElement.closest(".cm-line");
      const start = document.createRange();
      start.setStart(line, 0);
      start.setEnd(selection.anchorNode, selection.anchorOffset);
      return start.toString().endsWith(prefix);
    }, before);
  }
  await page.keyboard.press("Control+w");
  await button("全词匹配").click();
  await button("使用正则表达式").click();
  await panel.getByLabel("包含路径").fill("");

  // Hold an already decoded response so aborting its network request alone
  // cannot hide a stale publish bug. Only this renderer and one query are held.
  const pending = await page.evaluateHandle(() => {
    const original = window.fetch;
    const gate = Promise.withResolvers();
    const state = { ready: false, release: () => { window.fetch = original; gate.resolve(); } };
    window.fetch = async (url, init) => {
      const response = await original(url, init);
      if (!String(url).endsWith("/api/command") || !init?.body) return response;
      const command = JSON.parse(init.body);
      if (command.type !== "files.search" || command.query !== "greeting") return response;
      const data = await response.json();
      state.ready = true;
      await gate.promise;
      return Response.json(data);
    };
    return state;
  });
  try {
    await query.fill("greeting");
    await page.waitForFunction(state => state.ready, pending);
    await query.fill("canRun");
    assert.equal(await rows.count(), 0);
    await expectCount(1, 1);
  } finally {
    await pending.evaluate(state => state.release());
    await pending.dispose();
  }
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.deepEqual(await rows.locator("mark").allTextContents(), ["canRun"]);
  await button("清空搜索").click();
  assert.equal(await rows.count(), 0);
}
