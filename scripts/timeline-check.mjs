// Run after npm run build. Compare the same fixture across builds with --benchmark.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { MockAgentAdapter } from "../apps/server/dist/adapters/cliAdapters.js";
import { bindTestPort } from "./test-port.mjs";

const root = mkdtempSync(join(tmpdir(), "flow-timeline-"));
const project = join(root, "Flow");
mkdirSync(project);
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
process.env.CODEX_HOME = join(root, ".codex");
const server = await createFlowServer({ port, dataDir: join(root, "runtime") });
const createSession = server.sessions.createSession.bind(server.sessions);
server.sessions.createSession = request => {
  assert.equal(request.providerId, "mock");
  return createSession(request);
};
const runTurn = MockAgentAdapter.prototype.runTurn;
let app, emit, finish;
try {
  await server.executeCommand({ type: "project.import", repoPath: project });
  const worktreeId = server.store.getSnapshot().worktrees[0].id;
  const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + server.port };
  delete env.FLOW_RENDERER_URL;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, env,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile"),
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
  });
  const page = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.webContents.setBackgroundThrottling(false);
    win.setContentSize(1460, 920);
  });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(15000);
  const timeline = page.getByRole("log", { name: "聊天记录" });
  const button = name => page.getByRole("button", { name, exact: true });
  const frames = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const gap = () => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  await page.getByRole("textbox", { name: "聊天输入框" }).waitFor();
  const { session } = await server.executeCommand({
    type: "session.create", providerId: "mock", surface: "chat", title: "千条记录", worktreeId,
  });
  await page.getByRole("button", { name: /^展开 .* 的会话 · 1 会话/ }).click();
  const conversation = page.getByRole("button", { name: /打开.*千条记录/ });
  await conversation.waitFor();
  const image = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 200;
    canvas.height = 92;
    return { mime: "image/png", name: "示例.png", base64: canvas.toDataURL().split(",")[1] };
  });
  const tool = { id: "command", name: "shell", status: "done", summary: "离线输出", outputPreview: "输出行\n".repeat(60) };
  const tools = Array.from({ length: 6 }, (_, i) => ({
    ...tool, id: "t" + i, status: i === 1 || i === 3 ? "error" : "done",
    summary: i === 1 ? "probe --save-709" : "probe " + i,
    outputPreview: i === 1 ? "QFAIL-709\n" + "诊断行\n".repeat(80) + "QFAIL-709" : "ok",
  }));
  for (let i = 0; i < 1000; i++) {
    const text = i % 2 ? "**检查** 第 " + i + " 条\n\n- 完成 `task`\n- 收集记录" : "问题 " + i;
    const marker = [12, 500, 975].includes(i) ? " 检索样本" : "";
    const long = i === 721 ? "\n\n第一处 **空队列**\n\n" + "段落\n\n".repeat(45) +
      "Q17 第二处 空**队列**\n\n" + "段落\n\n".repeat(45) + "第三处 `空队列`\n\n定位长文末段并复制\n\n" + "结尾\n\n".repeat(6) : "";
    server.store.insertSessionMessage({
      id: "m" + i, sessionId: session.id, role: i % 2 ? "assistant" : "user", source: "chat",
      status: "completed", createdAt: new Date(1700000000000 + i).toISOString(),
      toolEvents: i === 333 ? tools : i % 10 === 9 ? [tool] : [], content: text + marker + long,
    }, i === 498 ? Array(4).fill(image) : []);
  }
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const work = async () => (await cdp.send("Performance.getMetrics")).metrics.find(m => m.name === "TaskDuration").value * 1000;
  const initialTasks = await work();
  const start = performance.now();
  await conversation.click();
  await timeline.locator('[data-message="m999"] .message-body strong').waitFor();
  await frames();
  const openMs = Math.round(performance.now() - start);
  const openTasksMs = Math.round(await work() - initialTasks);
  const mounted = await timeline.locator("[data-message]").count();
  const nodes = await timeline.locator("*").count();
  const openingGap = await gap();

  // Send deltas through the real session service and WebSocket. Wait for each expanded
  // preview to reach the DOM so the benchmark cannot collapse into one batched update.
  MockAgentAdapter.prototype.runTurn = (_, send) => new Promise(resolve => {
    emit = n => send({ type: "tool_activity", tool: {
      ...tool, status: "running", summary: "流式输出", outputPreview: "行\n".repeat(n) + "进度 " + n,
    } });
    finish = () => resolve({ outputText: "已完成" });
    emit(0);
  });
  const composer = page.getByRole("textbox", { name: "聊天输入框" });
  await composer.fill("测试增量");
  await button("发送").click();
  await timeline.locator("summary").filter({ hasText: "流式输出" }).click();
  const streamTasks = await work();
  const stream = performance.now();
  for (let n = 1; n <= 40; n++) {
    emit(n);
    await page.waitForFunction(n => document.querySelector(".activity-detail[open] pre")?.textContent.endsWith("进度 " + n), n);
  }
  await frames();
  const streamGap = await gap();
  const stream40Ms = Math.round(performance.now() - stream);
  const streamTasksMs = Math.round(await work() - streamTasks);
  console.log({ openMs, openTasksMs, mounted, nodes, openingGap, stream40Ms, streamTasksMs, streamGap });
  if (!process.argv.includes("--benchmark")) {
    assert.ok(openingGap <= 1, "opening a new conversation should follow the end");
    assert.ok(streamGap <= 1, "streaming output should follow at the end");
    assert.ok(mounted < 60, "only render a window of messages");
    assert.ok(await timeline.locator("[data-message]").count() < 60, "keep the stream windowed");
    const row = i => timeline.locator('[data-message="m' + i + '"]');
    const find = page.getByPlaceholder("在聊天中查找");
    const y = locator => locator.evaluate(el =>
      el.getBoundingClientRect().top - el.closest(".timeline").getBoundingClientRect().top);
    async function checkMark(counter, text, paragraph) {
      await frames();
      assert.equal(await page.locator(".inline-find small").innerText(), counter);
      const mark = await timeline.evaluate(view => {
        const hits = [...CSS.highlights.get("chat-hit")];
        const range = hits[0], rect = range.getBoundingClientRect(), bounds = view.getBoundingClientRect();
        return { count: hits.length, text: range.toString(), offset: range.startOffset,
          paragraph: range.startContainer.parentElement.closest("p")?.textContent,
          visible: rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom };
      });
      assert.equal(mark.count, 1);
      assert.equal(mark.text, text);
      assert.ok(mark.visible, "the actual occurrence must be in view");
      if (paragraph) assert.ok(mark.paragraph.includes(paragraph));
      return mark.offset;
    }
    async function checkHit(i) {
      await timeline.locator('[data-message="m' + i + '"].found').waitFor();
      await frames();
      assert.ok(await row(i).evaluate(el => {
        const rect = el.getBoundingClientRect(), view = el.closest(".timeline").getBoundingClientRect();
        return rect.top < view.bottom && rect.bottom > view.top;
      }), "offscreen hit " + i + " must be in view");
      assert.ok(await timeline.locator("[data-message]").count() < 60);
    }
    assert.equal(await row(12).count(), 0);
    const images = Promise.withResolvers();
    await page.route("**/api/command", async route => {
      if (route.request().method() === "POST" && route.request().postDataJSON().type === "session.images") {
        await images.promise;
      }
      await route.continue();
    });
    await page.keyboard.press("Control+f");
    await find.fill("检索样本");
    await checkHit(12);
    await find.press("Shift+Enter");
    await checkHit(975);
    await button("上一个").click();
    await checkHit(500);
    await find.press("Escape");
    await button("回到底部").waitFor();
    const placeholder = await row(498).evaluate(el => el.offsetHeight);
    await timeline.evaluate((el, delta) => { el.scrollTop += delta; }, await y(row(500)) + 10);
    await frames();
    const beforeLoad = await y(row(500));
    images.resolve();
    await row(498).locator("img").last().waitFor();
    await frames();
    assert.ok(await row(498).evaluate(el => el.offsetHeight) > placeholder);
    assert.ok(Math.abs(await y(row(500)) - beforeLoad) < 2, "delayed images above the reader must not shift text");
    await page.keyboard.press("Control+f");
    await find.fill("问题 500");
    await checkHit(500);
    const top = await y(row(500));
    emit(41);
    await frames();
    assert.ok(Math.abs(await y(row(500)) - top) < 2, "a stream should not move a parked reader");
    const tool = row(499).locator("summary");
    const toolTop = await y(tool);
    await tool.click();
    await row(499).locator("details[open]").waitFor();
    await frames();
    assert.ok(await gap() > 10000 && Math.abs(await y(tool) - toolTop) < 2,
      "expanding a tool during search should keep its summary in view");
    await timeline.evaluate(el => { el.scrollTop += 430; });
    await frames();
    const savedTool = await y(tool);
    await button("新建聊天").click();
    await timeline.waitFor({ state: "detached" });
    await page.getByRole("tab", { name: "千条记录" }).click();
    await row(499).locator("details[open]").waitFor();
    await frames();
    assert.ok(Math.abs(await y(tool) - savedTool) < 2, "preserve an expanded tool across tabs");
    assert.equal(await find.inputValue(), "问题 500", "restore the search without recentering it");
    await timeline.evaluate(el => { el.scrollTop -= 430; });
    await frames();
    await tool.click();
    await frames();
    assert.ok(Math.abs(await y(row(500)) - top) < 2);

    await page.keyboard.press("Control+k");
    const global = page.getByRole("combobox", { name: "搜索内容" });
    await global.fill("定位长文末段");
    await page.getByRole("option").filter({ hasText: "定位长文末段" }).click();
    await checkHit(721);
    const paragraph = row(721).getByText("定位长文末段并复制", { exact: true });
    assert.equal(await page.evaluate(() => [...CSS.highlights.get("chat-hit")][0].toString()), "定位长文末段");
    await find.press("Escape");
    assert.equal(await page.evaluate(() => CSS.highlights.get("chat-hit").size), 0);
    const line = await y(paragraph);
    assert.ok(line > 0 && line < await timeline.evaluate(el => el.clientHeight));
    await timeline.evaluate((el, y) => { el.scrollTop += y - el.clientHeight + 60; }, line);
    await frames();
    const lastRendered = () => timeline.locator("[data-message]").last().getAttribute("data-message");
    const lastBefore = await lastRendered();
    await paragraph.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
    });
    await timeline.evaluate(el => { el.scrollTop += el.clientHeight - 120; });
    emit(42);
    await frames();
    assert.notEqual(await lastRendered(), lastBefore, "selection must survive a window update");
    assert.equal(await page.evaluate(() => {
      let copied;
      document.addEventListener("copy", event => {
        event.preventDefault(); // leave the system clipboard alone
        const selection = getSelection();
        const body = selection.anchorNode.parentElement.closest(".message-body");
        copied = [body.closest("[data-message]").dataset.message, selection.toString()].join("/");
      }, { once: true });
      document.execCommand("copy");
      return copied;
    }), "m721/定位长文末段并复制");
    const saved = await y(paragraph);
    await button("新建聊天").click();
    await timeline.waitFor({ state: "detached" });
    await page.getByRole("tab", { name: "千条记录" }).click();
    await paragraph.waitFor();
    await frames();
    assert.ok(Math.abs(await y(paragraph) - saved) < 2, "tab switch should restore the same text");
    for (const fraction of [0.86, 0.04, 0.39, 0]) {
      await timeline.evaluate((el, f) => { el.scrollTop = (el.scrollHeight - el.clientHeight) * f; }, fraction);
      await frames();
      assert.ok(await timeline.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const rows = el.querySelectorAll("[data-message]");
        return rows.length < 60 && rows[0].getBoundingClientRect().top <= rect.top + 41 &&
          rows[rows.length - 1].getBoundingClientRect().bottom >= rect.bottom - 13;
      }), "no blank viewport after moving the scrollbar");
    }
    await row(0).waitFor();
    await page.keyboard.press("Control+f");
    await find.fill("问题 12");
    await checkHit(12);
    await button("回到底部").click();
    await timeline.locator(".turn-status").waitFor();
    await frames();
    assert.ok(await gap() <= 1);
    assert.equal(await find.inputValue(), "问题 12");
    assert.ok(await find.evaluate(input => input === document.activeElement));
    await find.press("Enter");
    // The literal prefix also matches 120, 122, 124, 126 and 128.
    await checkHit(120);
    await checkMark("2/6", "问题 12");
    console.log("Windowed history, reading position, image resize and search return passed");

    await find.fill("空队列");
    await checkHit(721);
    await checkMark("1/3", "空队列", "第一处");
    for (const [key, count, paragraph] of [
      ["Enter", "2/3", "第二处"], ["Enter", "3/3", "第三处"],
      ["Enter", "1/3", "第一处"], ["Shift+Enter", "3/3", "第三处"],
    ]) {
      await find.press(key);
      await checkMark(count, "空队列", paragraph);
    }
    await find.fill("probe --save-709");
    await checkHit(333);
    await checkMark("1/1", "probe --save-709");
    const earlier = row(333).locator(".earlier-tools");
    const failed = row(333).locator('[data-tool-id="t1"]');
    const isOpen = details => details.evaluate(el => el.open);
    assert.ok(await isOpen(earlier));
    await find.fill("QFAIL-709");
    const firstOffset = await checkMark("1/2", "QFAIL-709");
    assert.ok(await isOpen(failed));
    await find.press("Enter");
    assert.ok(await checkMark("2/2", "QFAIL-709") > firstOffset);
    await find.press("Escape");
    await frames();
    assert.ok(!await isOpen(earlier) && !await isOpen(failed), "search-only expansion must be temporary");
    console.log("Markdown occurrences and folded tool output passed");
    await earlier.getByRole("button", { name: /2 个失败/ }).click();
    await frames();
    assert.ok(await failed.evaluate(el => el.open && document.activeElement === el.querySelector("summary")));
    await page.keyboard.press("Control+f");
    await find.fill("QFAIL-709");
    await find.press("Escape");
    await frames();
    assert.ok(await isOpen(earlier) && await isOpen(failed), "preserve user-opened details");

    // Hold each real queued turn in the mock adapter until the previous
    // viewport and focus assertions have finished. No provider is contacted.
    async function enqueuePair(prefix) {
      for (const n of [1, 2]) {
        await composer.fill(prefix + n);
        await button("加入待发队列").click();
        await page.waitForFunction(n => document.querySelectorAll(".queued-row").length === n, n);
      }
    }
    async function deliver(remaining) {
      const previous = finish;
      previous();
      await page.waitForFunction(n => document.querySelectorAll(".queued-row").length === n, remaining);
      for (let i = 0; finish === previous && i < 150; i++) await delay(50);
      assert.notEqual(finish, previous, "a queued turn should reach the mock adapter");
      await frames();
    }
    await enqueuePair("查找期间排队");
    console.log("Checking queued delivery during search");
    await page.keyboard.press("Control+f");
    await find.fill("Q17");
    await checkHit(721);
    const q17 = row(721).locator("p").filter({ hasText: "Q17" });
    const parked = await y(q17);
    for (const remaining of [1, 0]) {
      await deliver(remaining);
      assert.equal(await find.inputValue(), "Q17");
      assert.ok(await find.evaluate(input => document.activeElement === input));
      await checkMark("1/1", "Q17", "第二处");
      assert.ok(Math.abs(await y(q17) - parked) <= 8, "queued delivery moved Q17");
      const jump = button("回到底部");
      await jump.getByText(/条新消息 · 回到最新/).waitFor();
      assert.ok(await jump.evaluate(el => {
        const rect = el.getBoundingClientRect(), view = el.closest(".timeline-wrap").getBoundingClientRect();
        return rect.width < 240 && view.bottom - rect.bottom <= 16 && rect.bottom <= view.bottom;
      }), "new messages should stay clear of the search field");
      assert.ok(await timeline.locator("[data-message]").count() < 60);
    }
    await button("回到底部").click();
    await frames();
    assert.ok(await gap() <= 1);
    assert.equal(await find.inputValue(), "Q17");
    await find.press("Enter");
    await checkHit(721);
    await find.press("Escape");
    await enqueuePair("上滚期间排队");
    console.log("Checking queued delivery during selection");
    await timeline.evaluate(el => { el.scrollTop -= 80; });
    await frames();
    const reading = await y(q17);
    await deliver(1);
    assert.ok(Math.abs(await y(q17) - reading) <= 8, "manual scrolling should outlive queued turns");
    await q17.evaluate(el => window.getSelection().selectAllChildren(el));
    await deliver(0);
    assert.equal(await page.evaluate(() => getSelection().toString().trim()), "Q17 第二处 空队列");
    assert.ok(Math.abs(await y(q17) - reading) <= 8, "selection should keep its reading position");
    finish();
    await button("发送").waitFor();
    await composer.fill("本窗格主动发送");
    await button("发送").click();
    await timeline.getByText("本窗格主动发送", { exact: true }).waitFor();
    await frames();
    assert.ok(await gap() <= 1, "a local send should resume following");
    assert.equal(await button("回到底部").count(), 0);
    console.log("Timeline navigation checks passed");
  }
  assert.deepEqual(errors, []);
} finally {
  finish?.();
  MockAgentAdapter.prototype.runTurn = runTurn;
  await app?.close();
  await server.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
