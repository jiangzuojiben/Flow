import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

// Run after npm run build. The renderer, PTY, file service and preview webview
// are real. Only a local Node fixture runs inside the terminal.
const dir = mkdtempSync(join(tmpdir(), "flow-links-"));
const project = join(dir, "Flow Demo");
const outside = join(dir, "Other Project");
const spaced = join(project, "src", "target " + "component ".repeat(9) + "view.ts");
mkdirSync(join(project, "src"), { recursive: true });
mkdirSync(outside);
writeFileSync(join(project, "src", "relative.ts"), "first\nabcdef\n");
writeFileSync(join(project, "src", "same.ts"), "same file\n");
writeFileSync(join(project, "src", "other.ts"), "line1\nline2\nthird123\n");
writeFileSync(join(project, "guide.md"), "# Guide\npreview target\n");
writeFileSync(spaced, "one\ntwo\nzyxwvuts\n");
writeFileSync(join(outside, "outside.ts"), "outside\n");
writeFileSync(join(outside, "out.ts"), "outside\n");
symlinkSync(outside, join(project, "escape"), process.platform === "win32" ? "junction" : "dir");
const fixture = createServer((req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.end(req.url === "/after-rel" ? "<title>After relative preview</title>" : "<title>Flow preview fixture</title>");
});
const previewPort = await bindTestPort(fixture);
const preview = "http://localhost:" + previewPort + "/demo?q=transient-link#test";
const afterRelPreview = "http://localhost:" + previewPort + "/after-rel";
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(done => reservation.close(done));
process.env.CODEX_HOME = join(dir, "codex");
const server = await createFlowServer({ port, dataDir: join(dir, "runtime") });
let app;
try {
  const output = [
    "错误 ./src/relative.ts:2:4", "at render (" + spaced + ":3:6)", "src/relative.ts:2:99",
    "guide.md:1", "guide.md:2:5",
    "../Other Project/outside.ts:1", "TAIL_LEAK C:\\My.App src\\same.ts",
    outside + "\\out.ts and src/other.ts:3:2",
    "../outside.ts localhost:" + previewPort + "/after-rel",
    "escape/outside.ts:1",
    "http://localhost:" + port + "/api/health", "Local: " + preview,
  ].join("\n") + "\n";
  const script = join(dir, "diagnostics.cjs");
  writeFileSync(script, "process.stdout.write(" + JSON.stringify(output) + "); process.stdin.resume();");
  const create = server.ptys.createSession.bind(server.ptys);
  server.ptys.createSession = options => create({ ...options, executable: { file: process.execPath, args: [script] } });
  server.sessions.createSession = () => assert.fail("No agent may run in the terminal fixture");
  await server.executeCommand({ type: "project.import", repoPath: project });
  const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, env,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(dir, "profile")],
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  const errors = [];
  const reads = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", request => {
    if (!request.url().endsWith("/api/command")) return;
    const command = request.postDataJSON();
    if (command?.type === "files.read") reads.push(command.path);
  });
  await page.getByRole("textbox", { name: "聊天输入框" }).waitFor();
  await page.keyboard.press("Control+t");
  const click = async (label, ctrl = true) => {
    await page.waitForFunction(() => document.querySelector(".xterm-rows")?.textContent.includes("transient-link"));
    // xterm can split the label across spans and physical rows.
    const point = await page.locator(".xterm-rows").evaluate((rows, text) => {
      let offset = rows.textContent.indexOf(text);
      if (offset < 0) throw new Error("Missing terminal label: " + text);
      offset += Math.floor(text.length / 2);
      const walker = document.createTreeWalker(rows, NodeFilter.SHOW_TEXT);
      for (let node; (node = walker.nextNode()); offset -= node.length) {
        if (offset >= node.length) continue;
        const range = document.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + 1);
        const box = range.getBoundingClientRect();
        return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      }
    }, label);
    assert.ok(point);
    if (ctrl) await page.keyboard.down("Control");
    try { await page.mouse.click(point.x, point.y); }
    finally { if (ctrl) await page.keyboard.up("Control"); }
  };
  const expectCaret = async (text, column) => {
    await page.waitForFunction(([text, column]) => {
      const line = document.querySelector(".cm-activeLine");
      const cursor = getSelection();
      if (line?.textContent !== text || !cursor?.isCollapsed || !line.contains(cursor.anchorNode)) return false;
      const range = document.createRange();
      range.selectNodeContents(line);
      range.setEnd(cursor.anchorNode, cursor.anchorOffset);
      return range.toString().length === column - 1;
    }, [text, column]);
  };

  await click("relative.ts", false);
  await click("Project/outside");
  await click("src\\same.ts");
  await click("/api/health");
  await page.getByText("不能在预览标签中打开 Flow 自身的服务。").waitFor();
  await page.getByRole("button", { name: "关闭提示" }).click();
  assert.deepEqual(reads, []);
  await click("escape/outside");
  await page.getByText(/无法打开文件，请确认/).waitFor();
  assert.deepEqual(reads, ["escape/outside.ts"]);
  assert.equal(await page.locator(".browser-pane, .editor-pane").count(), 0);

  // A slow read must not replace the terminal after the user starts a search.
  const gate = Promise.withResolvers();
  const pauseRead = async route => {
    if (route.request().postDataJSON()?.type === "files.read") await gate.promise;
    await route.continue();
  };
  await page.route("**/api/command", pauseRead);
  const pending = page.waitForRequest(req => req.url().endsWith("/api/command") &&
    req.postDataJSON()?.type === "files.read");
  await click("relative.ts");
  const request = await pending;
  await page.keyboard.press("Control+f");
  const search = page.getByPlaceholder("查找终端输出");
  await search.waitFor();
  gate.resolve();
  await (await request.response()).finished();
  await page.unroute("**/api/command", pauseRead);
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.ok(await search.isVisible());
  await page.keyboard.press("Escape");

  await click("relative.ts");
  await expectCaret("abcdef", 4);
  await page.keyboard.press("Control+w");
  await click("view.ts:3:6");
  await expectCaret("zyxwvuts", 6);
  await page.keyboard.press("Control+w");
  await click("src/other.ts:3:2");
  await expectCaret("third123", 2);
  await page.keyboard.press("Control+w");
  await click("/after-rel");
  await page.getByRole("tab", { name: "After relative preview" }).waitFor();
  assert.equal(await page.getByLabel("网址", { exact: true }).inputValue(), afterRelPreview);
  await page.keyboard.press("Control+w");
  await click("transient-link");
  await page.getByRole("tab", { name: "Flow preview fixture" }).waitFor();
  assert.equal(await page.getByLabel("网址", { exact: true }).inputValue(), preview);
  assert.ok(!await page.evaluate(() => localStorage.getItem("flow.workbench.v1").includes("transient-link")));
  const jumpFromFloating = async label => {
    await page.keyboard.press("Control+Alt+a");
    await click(label);
    await page.locator(".floating-terminal").waitFor({ state: "hidden" });
  };
  await jumpFromFloating(":2:99");
  await expectCaret("abcdef", 7);
  await jumpFromFloating("relative.ts");
  await expectCaret("abcdef", 4);
  assert.equal(await page.locator(".floating-terminal").count(), 0);
  await page.keyboard.press("ArrowRight");
  await expectCaret("abcdef", 5);

  // A line-only link starts at column one. A subsequent jump to the same
  // Markdown tab must reveal source even when that tab is in preview mode.
  await jumpFromFloating("guide.md:1");
  await expectCaret("# Guide", 1);
  await page.keyboard.press("Control+Shift+v");
  const markdown = page.locator(".markdown-preview");
  await markdown.waitFor();
  await jumpFromFloating("guide.md:2:5");
  await markdown.waitFor({ state: "hidden" });
  await expectCaret("preview target", 5);
  await page.keyboard.press("ArrowLeft");
  await expectCaret("preview target", 4);

  // Reopening either tab must restore the user's cursor, not replay the link.
  await page.getByRole("tab", { name: "relative.ts", exact: true }).click();
  await expectCaret("abcdef", 5);
  await page.getByRole("tab", { name: "guide.md", exact: true }).click();
  await expectCaret("preview target", 4);
  assert.deepEqual(errors, []);
  console.log("Flow terminal Ctrl+click, editor location, file boundaries and local preview checks passed");
} finally {
  await app?.close().catch(() => {});
  await server.close();
  fixture.closeAllConnections();
  await new Promise(done => fixture.close(done));
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 });
}
