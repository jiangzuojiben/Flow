import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

// After building, run "node scripts/ux11-dirty.mjs" for all cases or append
// "unsaved 14" for just the CRLF reproduction. Only private fixtures are used.
const dir = mkdtempSync(join(tmpdir(), "flow-search-"));
const project = join(dir, "Alpha");
const other = join(dir, "Bravo");
const files = new Map();
function fixture(name, text, root = project) {
  const path = join(root, "src", name);
  files.set(path, Buffer.from(text));
  writeFileSync(path, text);
}
for (const root of [project, other]) mkdirSync(join(root, "src"), { recursive: true });
fixture("dirty.txt", "header\r\nfirst FOCUSPOINT + tail\r\nlater FOCUSPOINT\r\n");
fixture("dirty.txt", "Bravo FOCUSPOINT SECONDWORK\r\n", other);
fixture("dups.txt", "HITPAIR HITPAIR HITPAIR\r\nHITPAIR\r\n");
fixture("定位😀.txt", "header\r\n  中📎 杏桥 🧩杏桥\r\n");
fixture("external.txt", "left EXTERNAL target\r\nright EXTERNAL id\r\n");
fixture("note.md", "# NOTEHIT\r\nsecond NOTEHIT\r\n");
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(dir, "runtime") });
server.sessions.createSession = () => { throw new Error("Agent launch in search check"); };
const commands = [], errors = [];
let app;
try {
  const workspace = async repoPath => (await server.executeCommand({ type: "project.import", repoPath })).mainWorktree.id;
  const a = await workspace(project), b = await workspace(other);
  const env = { ...process.env, FLOW_SERVER_URL: "http://127.0.0.1:" + port, FLOW_E2E: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  const entry = fileURLToPath(new URL("../apps/desktop/dist-electron/main.cjs", import.meta.url));
  app = await electron.launch({
    executablePath: electronPath, env, timeout: 20000,
    args: [entry, "--user-data-dir=" + join(dir, "profile"), "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", request => {
    if (request.url().endsWith("/api/command") && request.method() === "POST") commands.push(request.postDataJSON());
  });
  const press = key => page.keyboard.press(key);
  const insert = text => page.keyboard.insertText(text);
  const selectProject = async id => {
    const button = page.locator('.wt-top[data-worktree="' + id + '"]');
    await button.click();
    await page.locator('.wt-top[data-worktree="' + id + '"][aria-current="page"]').waitFor();
  };
  await selectProject(a);
  await page.getByRole("textbox", { name: "聊天输入框" }).waitFor();
  const panel = page.getByLabel("右侧边栏", { exact: true });
  if (!await panel.isVisible()) await page.getByRole("button", { name: "切换右侧边栏 (Ctrl+L)" }).click();
  await panel.getByRole("button", { name: "搜索", exact: true }).click();
  const query = panel.getByLabel("搜索文件内容");
  const row = position => panel.locator(".match-row").filter({ has: page.locator("span", { hasText: new RegExp("^" + position + "$") }) });
  const search = async text => {
    const count = () => commands.filter(cmd => cmd.type === "files.search" && cmd.query === text).length;
    const before = count();
    await query.fill("");
    await panel.locator(".match-row").first().waitFor({ state: "hidden" });
    await query.fill(text);
    await panel.locator(".match-row").first().waitFor();
    assert.ok(count() > before, "A fresh search request must reach the server");
  };
  const selection = () => page.evaluate(() => {
    const lines = [...document.querySelectorAll(".cm-content .cm-line")];
    const sel = getSelection();
    const range = sel.rangeCount ? sel.getRangeAt(0) : null;
    const line = lines.find(el => el.contains(range?.startContainer));
    const prefix = document.createRange();
    if (line) {
      prefix.setStart(line, 0);
      prefix.setEnd(range.startContainer, range.startOffset);
    }
    return {
      text: sel.toString(), line: lines.indexOf(line) + 1, column: prefix.toString().length + 1,
      focused: !!document.activeElement?.matches(".cm-content"),
      dirty: !!document.querySelector('[role="tab"][aria-selected="true"] .modified'),
    };
  });
  const jump = async position => {
    await row(position).click();
    await page.locator(".cm-content:focus").waitFor();
    return selection();
  };
  const line = n => page.locator(".cm-content .cm-line").nth(n - 1).textContent();
  const contents = () => page.locator(".cm-content .cm-line").allTextContents();
  const noWrites = () => {
    assert.deepEqual(commands.filter(cmd => ["files.save", "files.create"].includes(cmd.type)), []);
    assert.ok(!JSON.stringify(commands).includes("LOCAL_EDIT"));
    for (const [path, data] of files) assert.deepEqual(readFileSync(path), data);
    assert.deepEqual(errors, []);
  };
  const expectJump = async (position, text, line, column, dirty = true) => {
    assert.deepEqual(await jump(position), { text, line, column, dirty, focused: true });
    assert.equal(await panel.getByRole("alert").count(), 0);
    noWrites();
  };
  const refused = async (position, expectedLines, dirty = true) => {
    await row(position).click();
    await panel.getByRole("alert").filter({ hasText: "无法确认原匹配位置" }).waitFor();
    assert.equal((await selection()).focused, false);
    assert.ok(await row(position).evaluate(el => el === document.activeElement));
    await press("q");
    assert.deepEqual(await contents(), expectedLines);
    assert.equal((await selection()).dirty, dirty);
    noWrites();
  };
  const replaceAndUndo = async (number, typed) => {
    const original = await contents();
    await press("q");
    assert.equal(await line(number), typed);
    await press("Control+z");
    assert.deepEqual(await contents(), original);
    assert.equal((await selection()).dirty, true);
    noWrites();
  };

  // Hold one *decoded* response. The renderer must discard it even if network
  // cancellation no longer has any effect, or remap against edits made in flight.
  const delayResponse = async (type, start, whilePending) => {
    const pending = await page.evaluateHandle(type => {
      const original = window.fetch;
      const gate = Promise.withResolvers();
      const state = { ready: false, release: () => { window.fetch = original; gate.resolve(); } };
      window.fetch = async (url, init) => {
        const response = await original(url, init);
        if (state.ready || !String(url).endsWith("/api/command") || !init?.body ||
          JSON.parse(init.body).type !== type) return response;
        const data = await response.json();
        state.ready = true;
        await gate.promise;
        return Response.json(data);
      };
      return state;
    }, type);
    try {
      await start();
      await page.waitForFunction(state => state.ready, pending);
      await whilePending();
    } finally {
      await pending.evaluate(state => state.release());
      await pending.dispose();
    }
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  };
  const expected = { text: "FOCUSPOINT", line: 2, column: 7, focused: true, dirty: false };
  await search("FOCUSPOINT");
  assert.deepEqual(await jump("2:7"), expected);
  await press("ArrowLeft");
  await insert("LOCAL_EDIT ");
  await page.locator(".modified").waitFor();
  const before = await line(2);
  assert.equal(before, "first LOCAL_EDIT FOCUSPOINT + tail");
  await search("FOCUSPOINT");
  const actual = await jump("2:7");
  await press("q");
  const typed = await line(2);
  await press("Control+z");
  const undone = await line(2);
  noWrites();
  console.log("unsaved", process.argv[3] ?? "", { actual, before, typed, undone, diskUnchanged: true, saves: 0 });
  assert.deepEqual(actual, { ...expected, column: 18, dirty: true });
  assert.equal(typed, "first LOCAL_EDIT q + tail");
  assert.equal(undone, before);
  assert.equal((await selection()).dirty, true);

  if (process.argv[2] !== "unsaved") {
    console.log("Checking cached history, worktree identity and end-of-file edits");
    await expectJump("2:7", "FOCUSPOINT", 2, 18);
    await selectProject(b);
    await search("FOCUSPOINT");
    await expectJump("1:7", "FOCUSPOINT", 1, 7, false);
    assert.equal(await line(1), "Bravo FOCUSPOINT SECONDWORK");
    await selectProject(a);
    await search("FOCUSPOINT");
    await expectJump("2:7", "FOCUSPOINT", 2, 18);
    await press("Control+z");
    assert.equal((await selection()).dirty, false);
    await press("Control+End");
    await insert("APPENDED");
    await expectJump("2:7", "FOCUSPOINT", 2, 7);
    assert.equal(await line(4), "APPENDED");
    await press("Control+z");
    assert.equal((await selection()).dirty, false);

    console.log("Checking inserted and deleted lines and a shortened prefix");
    for (const [keys, replacement, number, column] of [
      [["ArrowLeft", "Home", "Enter"], "", 3, 7],
      [["ArrowLeft", "Home", "Control+Shift+Home", "Backspace"], "", 1, 7],
      [["ArrowLeft", "Shift+Home"], "x ", 2, 3],
    ]) {
      await expectJump("2:7", "FOCUSPOINT", 2, 7, false);
      for (const key of keys) await press(key);
      if (replacement) await insert(replacement);
      await search("FOCUSPOINT");
      await expectJump("2:7", "FOCUSPOINT", number, column);
      await replaceAndUndo(number, (replacement || "first ") + "q + tail");
      await press("Control+z");
      assert.equal((await selection()).dirty, false);
    }

    console.log("Checking identical neighbours, removed and modified hits, and a cached unrelated selection");
    await search("HITPAIR");
    await expectJump("1:9", "HITPAIR", 1, 9, false);
    await press("ArrowLeft");
    await insert("HITPAIR ");
    await expectJump("1:9", "HITPAIR", 1, 17);
    await replaceAndUndo(1, "HITPAIR HITPAIR q HITPAIR");
    await expectJump("1:17", "HITPAIR", 1, 25);
    await press("Control+z");
    await expectJump("1:9", "HITPAIR", 1, 9, false);
    await press("Shift+ArrowRight");
    await press("Backspace");
    await search("HITPAIR");
    await refused("1:9", ["HITPAIR HITPAIR", "HITPAIR", ""]);
    await expectJump("1:17", "HITPAIR", 1, 9);
    await press("Control+z");
    await expectJump("1:9", "HITPAIR", 1, 9, false);
    await insert("BROKEN!");
    await expectJump("1:1", "HITPAIR", 1, 1);
    await search("FOCUSPOINT");
    await expectJump("2:7", "FOCUSPOINT", 2, 7, false);
    await search("HITPAIR");
    await refused("1:9", ["HITPAIR BROKEN! HITPAIR", "HITPAIR", ""]);
    await refused("1:9", ["HITPAIR BROKEN! HITPAIR", "HITPAIR", ""]);

    console.log("Checking Unicode regex, zero-width hits, lookbehind and whole-word boundaries");
    const toggle = name => panel.getByRole("button", { name, exact: true }).click();
    await search("杏桥");
    await expectJump("2:12", "杏桥", 2, 12, false);
    await press("ArrowLeft");
    await insert("文🌏 ");
    await expectJump("2:12", "杏桥", 2, 16);
    await toggle("使用正则表达式");
    await search("杏[桥]");
    await expectJump("2:12", "杏桥", 2, 16);
    await search("(?=杏桥)");
    await expectJump("2:12", "", 2, 16);
    await replaceAndUndo(2, "  中📎 杏桥 🧩文🌏 q杏桥");
    await search("(?<=🧩)杏桥");
    await refused("2:12", ["header", "  中📎 杏桥 🧩文🌏 杏桥", ""]);
    await toggle("使用正则表达式");
    await toggle("全词匹配");
    await search("杏桥");
    await expectJump("2:12", "杏桥", 2, 16);
    await press("ArrowLeft");
    await insert("字");
    await refused("2:12", ["header", "  中📎 杏桥 🧩文🌏 字杏桥", ""]);
    await toggle("全词匹配");

    console.log("Checking a live edit during a read and superseded opens and searches");
    await search("FOCUSPOINT");
    await expectJump("2:7", "FOCUSPOINT", 2, 7, false);
    const openFirst = () => row("2:7").click();
    await delayResponse("files.read", openFirst, async () => {
      await page.locator(".cm-content").click();
      await press("Control+Home");
      await press("ArrowDown");
      await insert("PENDING ");
      assert.equal(await line(2), "PENDING first FOCUSPOINT + tail");
    });
    await page.waitForFunction(() => getSelection()?.toString() === "FOCUSPOINT");
    assert.deepEqual(await selection(), { ...expected, column: 15, dirty: true });
    await replaceAndUndo(2, "PENDING first q + tail");
    await delayResponse("files.read", openFirst, () => expectJump("3:7", "FOCUSPOINT", 3, 7));
    assert.deepEqual(await selection(), { ...expected, line: 3, dirty: true });
    await delayResponse("files.read", openFirst, () => search("HITPAIR"));
    assert.ok(await query.evaluate(el => el === document.activeElement));
    await delayResponse("files.search", () => query.fill("FOCUSPOINT"), () => search("杏桥"));
    assert.equal(await query.inputValue(), "杏桥");
    assert.deepEqual(await panel.locator(".match-row mark").allTextContents(), ["杏桥", "杏桥"]);
    assert.equal((await selection()).focused, false);

    console.log("Checking that a superseded cold open cannot replay on tab return");
    await search("NOTEHIT");
    await delayResponse("files.read", () => row("1:3").click(), async () => {
      await page.getByRole("tab", { name: "dirty.txt", exact: true }).click();
      await page.locator(".cm-content .cm-line").filter({ hasText: "PENDING" }).waitFor();
    });
    assert.equal(await line(2), "PENDING first FOCUSPOINT + tail");
    await page.getByRole("tab", { name: "note.md", exact: true }).click();
    await page.locator(".cm-content .cm-line").filter({ hasText: "# NOTEHIT" }).waitFor();
    assert.notEqual((await selection()).text, "NOTEHIT");
    await expectJump("1:3", "NOTEHIT", 1, 3, false);

    console.log("Checking external rewrites with dirty conflicts, auto-sync and a delayed cold open");
    await search("EXTERNAL");
    await expectJump("2:7", "EXTERNAL", 2, 7, false);
    const external = ["left EXTERNAL target", "right EXTERNAL id", ""];
    const rewritten = ["left REPLACED target", "right EXTERNAL id", ""];
    const dirtyExternal = ["left EXTERNAL target", "right LOCAL EXTERNAL id", ""];
    const rewrite = () => fixture("external.txt", rewritten.join("\r\n"));
    const activeDirty = page.locator('[role="tab"][aria-selected="true"] .modified');
    await press("ArrowLeft");
    await insert("LOCAL ");
    await activeDirty.waitFor();
    rewrite();
    await refused("1:6", dirtyExternal, true);
    await search("EXTERNAL");
    await refused("2:7", dirtyExternal, true);
    const banner = page.locator(".external-change");
    await banner.waitFor();
    await banner.getByRole("button", { name: "保留本地编辑", exact: true }).click();
    await banner.waitFor({ state: "hidden" });
    await refused("2:7", dirtyExternal, true);
    await page.getByRole("button", { name: "重新加载文件", exact: true }).click();
    await page.getByRole("button", { name: "重新加载", exact: true }).click();
    await activeDirty.waitFor({ state: "hidden" });
    await page.locator(".cm-content .cm-line").filter({ hasText: "left REPLACED target" }).waitFor();
    await expectJump("2:7", "EXTERNAL", 2, 7, false);
    fixture("external.txt", external.join("\r\n"));
    await page.locator(".cm-content .cm-line").filter({ hasText: "left EXTERNAL target" }).waitFor();
    await search("EXTERNAL");
    rewrite();
    await page.locator(".cm-content .cm-line").filter({ hasText: "left REPLACED target" }).waitFor();
    await refused("1:6", rewritten, false);
    await search("EXTERNAL");
    await expectJump("2:7", "EXTERNAL", 2, 7, false);
    fixture("external.txt", external.join("\r\n"));
    await page.locator(".cm-content .cm-line").filter({ hasText: "left EXTERNAL target" }).waitFor();
    await search("NOTEHIT");
    await expectJump("1:3", "NOTEHIT", 1, 3, false);
    await press("Control+Shift+v");
    await page.locator(".markdown-preview").waitFor();
    await expectJump("2:8", "NOTEHIT", 2, 8, false);
    await search("EXTERNAL");
    await delayResponse("files.read", () => row("1:6").click(), rewrite);
    await panel.getByRole("alert").filter({ hasText: "无法确认原匹配位置" }).waitFor();
    assert.equal((await selection()).focused, false);
    await press("q");
    const finalContents = await contents();
    assert.ok(
      JSON.stringify(finalContents) === JSON.stringify(external) ||
      JSON.stringify(finalContents) === JSON.stringify(rewritten),
      "Delayed cold open refusal must not allow typing into the buffer"
    );
    assert.equal((await selection()).dirty, false);
    noWrites();
    console.log("Passed search navigation checks with byte-identical fixtures and zero saves");
  }
} finally {
  // Discard only this test's private unsaved buffer when closing its window.
  await app?.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(win => win.destroy()));
  await app?.close();
  await server.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
