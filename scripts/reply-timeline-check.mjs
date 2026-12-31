import assert from "node:assert/strict";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

// Exercise the real streaming reducer, persisted message, virtual list and
// clipboard action with a disposable local provider. Leave the OS clipboard alone.
await withDesktopHarness({ failureName: "reply-timeline-failure" }, async ctx => {
  const { server, page, press, composer, button, count, shot, until, snapshot } = ctx;
  const answer = "插件系统已接入 Flow，Meshy 可由智能体调用。\n\n### 验证结果\n\n- 已检查工具发现和权限审批\n- 已验证工作区内的文件保存\n\n查看 \`README.md\` 了解配置方式。";
  const resume = Promise.withResolvers();
  const end = Promise.withResolvers();
  server.sessions.adapters.get("mock").runTurn = async (req, emit) => {
    let outputText = "";
    function text(id, value, phase = "commentary") {
      const delta = (outputText ? "\n" : "") + value;
      outputText += delta;
      emit({ type: "text_delta", text: delta, item: { id, phase } });
    }
    function tool(i) {
      const item = { id: "cmd" + i, name: "shell", summary: "npm run check -- " + i };
      emit({ type: "tool_activity", tool: { ...item, status: "running" } });
      emit({ type: "tool_activity", tool: { ...item, status: i % 17 ? "done" : "error", outputPreview: "日志编号-" + i } });
    }
    text("start", "先检查插件入口和工具授权。");
    tool(1);
    text("step", "已定位插件清单，正在核对权限。");
    tool(2);
    await resume.promise;
    for (let i = 3; i <= 359; ++i) {
      if (i % 7 === 0) text("progress" + i, "正在验证工具调用，检查点 " + i + "。");
      tool(i);
    }
    await end.promise;
    text("answer", answer, "final_answer");
    emit({ type: "turn_done", outputText, durationMs: 5381696, exitCode: 0 });
    return { outputText, durationMs: 5381696, exitCode: 0 };
  };
  try {
    await ctx.importProjectViaPath();
    await button("模型和推理强度").click();
    await button("Mock").click();
    await press("Escape");
    await composer.fill("为 Flow 接入 Meshy 插件，验证智能体调用和权限审批。");
    await composer.press("Enter");
    const row = page.locator(".from-agent").last();
    const group = row.locator(".work-log");
    await count(row.locator(".work-progress"), 2);
    await count(row.locator("[data-tool-id]"), 2);
    assert.deepEqual(await row.locator(".work-progress,[data-tool-id]").evaluateAll(els =>
      els.map(el => el.dataset.toolId || el.dataset.progressIndex)), ["0", "cmd1", "1", "cmd2"]);
    await shot("reply-live");
    resume.resolve();
    await row.locator('[data-tool-id="cmd359"]').waitFor();
    await count(row.locator(".work-progress"), 1);
    end.resolve();
    const body = row.locator(".message-body.completed");
    await body.locator("h3").waitFor();
    assert.equal(await body.locator("p").first().innerText(), answer.split("\n")[0]);
    const summary = group.locator(":scope > summary");
    assert.match(await summary.innerText(), /53 条进度[\s\S]*359 次操作[\s\S]*21 次操作失败/);
    await count(row.locator(".work-progress"), 0);
    assert.doesNotMatch(await page.locator(".composer-wrap").innerText(), /请定位失败原因/);
    await shot("reply-finished");
    await page.evaluate(() => { navigator.clipboard.writeText = async text => { window.copied = text; }; });
    await button("复制答复", row).click();
    assert.equal(await page.evaluate(() => window.copied), answer);
    await summary.click();
    await count(row.locator(".work-progress"), 53);
    await count(row.locator("[data-tool-id]"), 359);
    await page.locator(".jump").waitFor();
    const docked = await page.evaluate(() => document.querySelector(".timeline").getBoundingClientRect().bottom <=
      document.querySelector(".jump").getBoundingClientRect().top);
    assert.ok(docked, "Jump button must not obscure conversation text");
    await shot("reply-expanded");
    await summary.click();
    await count(row.locator(".work-progress"), 0);
    await group.locator(".tool-failures").click();
    await row.locator('[data-tool-id="cmd17"][open] pre').waitFor();
    await summary.click();
    await count(row.locator(".work-progress"), 0);
    await composer.focus();
    await press("Control+f");
    const find = page.getByPlaceholder("在聊天中查找");
    await find.fill("检查点 217");
    await until(async () => row.getByText(/检查点 217/).isVisible(), "progress search");
    await find.fill("日志编号-151");
    await row.locator('[data-tool-id="cmd151"][open] pre').waitFor();
    await press("Escape");
    const stored = server.store.listSessionMessages(snapshot().agentSessions[0].id).at(-1);
    assert.equal(stored.replyParts.length, 54);
    assert.equal(stored.replyParts.at(-1).toolCount, 359);
    await ctx.resize(860, 720);
    await until(() => summary.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "work summary overflow");
    await shot("reply-narrow");
    await page.reload();
    await body.locator("h3").waitFor();
    await count(row.locator(".work-progress"), 0);
    console.log("Verified live interleaving, 53 updates, 359 tools, 21 errors, copy, search, persistence and reload");
  } finally {
    resume.resolve();
    end.resolve();
  }
});
