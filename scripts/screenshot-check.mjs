import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

// Real, isolated webview and composer. No session or installed agent should
// ever be invoked, even when the destination is a brand new draft.
const dir = mkdtempSync(join(tmpdir(), "flow-screenshot-"));
process.env.CODEX_HOME = join(dir, "codex");
const project = join(dir, "Fixture");
mkdirSync(project);
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(dir, "runtime") });
const { installedAgents, agentSettings } = server.store.getSnapshot();
const mock = installedAgents.find(a => a.providerId === "mock");
server.store.setAgentStateProvider(() => ({
  installedAgents: [mock, { ...mock, providerId: "dsh", displayName: "DeepSeek Harness", supportsImageInput: false }],
  agentSettings: { ...agentSettings, revision: 1, preferred: "mock" },
}));
const attempts = [];
for (const method of ["createSession", "sendMessage", "manageQueue"]) {
  server.sessions[method] = () => { attempts.push(method); throw new Error("Unexpected agent request"); };
}
const fixture = createServer((_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html><title>隔离截图页</title>
    <style>body{margin:0;background:#142844} main{height:100vh;margin-left:50vw;background:#ecbd67}</style>
    <main></main><script>
      if (window.flowDesktop || window.require || window.process) document.title = "Unexpected bridge";
      document.onpointerdown = () => document.title = "Unexpected click";
    </script>`);
});
let app, page;
const errors = [];
try {
  const url = "http://127.0.0.1:" + await bindTestPort(fixture) + "/?private=not-for-chat";
  await server.executeCommand({ type: "project.import", repoPath: project });
  const env = { ...process.env, FLOW_SERVER_URL: "http://127.0.0.1:" + server.port, FLOW_E2E: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, env, timeout: 20000,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(dir, "profile"),
      "--force-device-scale-factor=1.5", "--disable-renderer-backgrounding", "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows"],
  });
  page = await app.firstWindow();
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(12000);
  const button = name => page.getByRole("button", { name, exact: true });
  const tab = name => page.getByRole("tab", { name, exact: true });
  const press = key => page.keyboard.press(key);
  const composer = page.getByLabel("聊天输入框", { exact: true });
  const upload = page.getByLabel("选择附件");
  const attachments = () => page.locator(".attachment-list button span").allTextContents();
  const browser = tab("隔离截图页");
  const shot = button("网页截图标注");
  const region = page.locator(".screenshot-region");
  const canvas = page.getByLabel("截图标注画布");
  const preview = page.getByAltText("网页截图预览");
  const select = page.getByLabel("目标聊天");
  const choose = async name => select.selectOption({ label: await select.locator("option").filter({ hasText: name }).innerText() });
  const drag = async (locator, x1, y1, x2, y2) => {
    await locator.waitFor();
    const { x, y, width, height } = await locator.boundingBox();
    await page.mouse.move(x + width * x1, y + height * y1);
    await page.mouse.down();
    await page.mouse.move(x + width * x2, y + height * y2, { steps: 2 });
    await page.mouse.up();
  };
  const capture = async () => {
    await shot.click();
    await drag(region, 0.76, 0.72, 0.24, 0.28);
    await canvas.waitFor();
  };
  const mixed = ["one.txt", "prior.png", "two.txt"];
  const original = "  保留草稿原文\n  和末尾换行\n";
  await composer.fill(original);
  const png = Buffer.from(await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]), "base64");
  const image = name => ({ name, buffer: png, mimeType: "image/png" });
  const text = name => ({ name, buffer: Buffer.from(name), mimeType: "text/plain" });
  await upload.setInputFiles([text(mixed[0]), image(mixed[1]), text(mixed[2])]);
  await page.getByTitle("移除附件 two.txt").waitFor();
  await button("新标签页").click();
  await page.getByRole("menuitem", { name: "新建聊天" }).click();
  await button("模型和推理强度").click();
  await button("DeepSeek Harness").click();
  await press("Escape");
  await composer.fill("纯文字原稿");
  await upload.setInputFiles([text("code.txt")]);
  await page.getByTitle("移除附件 code.txt").waitFor();

  console.log("Checking region boundaries, tab changes and navigation");
  await press("Control+Shift+b");
  assert.ok(await shot.isDisabled());
  await page.getByLabel("网址", { exact: true }).fill(url);
  await press("Enter");
  await browser.waitFor();
  await shot.click();
  await region.click();
  await page.getByRole("alert").filter({ hasText: "选区太小" }).waitFor();
  await press("Escape");
  await region.waitFor({ state: "hidden" });
  const view = page.locator("webview");
  assert.equal(await view.evaluate(el => el.partition), "flow-preview-" + server.store.getSnapshot().worktrees[0].id);
  const viewId = await view.evaluate(el => el.getWebContentsId());
  assert.ok(await app.evaluate(({ BrowserWindow, webContents }, id) =>
    webContents.fromId(id).hostWebContents === BrowserWindow.getAllWindows()[0].webContents, viewId));
  // A broken native readback must never expose pixels outside the selection.
  await view.evaluate(el => {
    el.capturePage = async () => {
      delete el.capturePage;
      return {
        isEmpty: () => false, getSize: () => ({ width: 9000, height: 9000 }),
        toDataURL: () => { el.unexpectedExport = true; },
      };
    };
  });
  await shot.click();
  await drag(region, 0.1, 0.1, 0.3, 0.3);
  await page.getByRole("alert").filter({ hasText: "无法截取此区域" }).waitFor();
  assert.equal(await view.evaluate(el => el.unexpectedExport), undefined);
  await press("Escape");
  // Hold only the result of a real capture. It may no longer be consumed by
  // the picker after leaving and returning to this browser tab.
  await view.evaluate(el => {
    const capture = el.capturePage.bind(el);
    el.capturePage = rect => {
      delete el.capturePage;
      const pending = capture(rect);
      return new Promise(resolve => { el.finishScreenshot = () => resolve(pending); });
    };
  });
  await shot.click();
  await drag(region, 0.2, 0.2, 0.6, 0.6);
  await page.getByText("正在截取选区…").waitFor();
  await tab("Flow Mock Chat").click();
  await browser.click();
  await view.evaluate(el => { el.finishScreenshot(); delete el.finishScreenshot; });
  assert.equal(await region.count(), 0);
  assert.equal(await canvas.count(), 0);
  await capture();
  await view.evaluate(el => { void el.loadURL(el.getURL() + "#updated"); });
  await canvas.waitFor({ state: "hidden" });
  await capture();
  await button("预览截图").click();
  await preview.waitFor();
  const originalPng = await preview.getAttribute("src");
  await button("返回标注").click();
  await drag(canvas, 0.1, 0.3, 0.9, 0.8);
  await button("预览截图").click();
  assert.ok(await preview.getAttribute("src") !== originalPng, "Editing a preview must invalidate the previous PNG");
  await button("取消截图").click();
  await tab("Flow Mock Chat").click();
  assert.equal(await composer.inputValue(), original);
  assert.deepEqual(await attachments(), mixed);
  await browser.click();

  console.log("Checking zoom, arrow, text, undo, exact PNG preview and mixed draft append");
  await shot.click();
  const box = await region.boundingBox();
  await page.mouse.move(box.x + 60, box.y + 40);
  await page.mouse.down();
  await press("Control+Equal");
  await page.waitForFunction(() => window.flowDesktop.getWindowZoom() > 1);
  await page.mouse.move(box.x + 210, box.y + 130);
  await page.mouse.up();
  await page.getByRole("alert").filter({ hasText: "已变化" }).waitFor();
  await press("Escape");
  await view.evaluate(el => el.setZoomFactor(1.3));
  await page.waitForFunction(() => document.querySelector("webview").getZoomFactor() > 1.2);
  await capture();
  const pixels = await canvas.evaluate(el => {
    const ctx = el.getContext("2d");
    const sample = x => [...ctx.getImageData(el.width * x, el.height / 2, 1, 1).data];
    const frame = document.querySelector("webview").getBoundingClientRect();
    return {
      left: sample(0.46), right: sample(0.54), width: el.width, height: el.height,
      expectedWidth: frame.width * 0.52 * devicePixelRatio, expectedHeight: frame.height * 0.44 * devicePixelRatio,
    };
  });
  assert.deepEqual(pixels.left, [20, 40, 68, 255]);
  assert.deepEqual(pixels.right, [236, 189, 103, 255]);
  assert.ok(Math.abs(pixels.width - pixels.expectedWidth) < 6 && Math.abs(pixels.height - pixels.expectedHeight) < 6);
  await drag(canvas, 0.2, 0.5, 0.8, 0.5);
  await button("文字").click();
  await button("蓝色标注").click();
  await canvas.click({ position: { x: 26, y: 22 } });
  assert.ok(await page.getByLabel("标注文字", { exact: true }).evaluate(el => document.activeElement === el));
  await page.keyboard.insertText("请对齐此处");
  await press("Enter");
  await press("Control+z");
  assert.ok(await button("重做标注").isEnabled());
  await press("Control+y");
  assert.ok(await button("重做标注").isDisabled());
  await button("撤销标注").click();
  await button("重做标注").click();
  await button("预览截图").click();
  await preview.waitFor();
  const src = await preview.getAttribute("src");
  assert.match(src, /^data:image\/png;base64,/);
  assert.ok(await preview.evaluate(async img => {
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    let arrow = 0, text = 0, glyphs = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] === 219 && data[i + 1] === 50 && data[i + 2] === 69) arrow++;
      if (data[i] === 25 && data[i + 1] === 100 && data[i + 2] === 217) text++;
      if (i < data.length / 3 && data[i] === 255 && data[i + 1] === 255 && data[i + 2] === 255) glyphs++;
    }
    return arrow > 100 && text > 100 && glyphs > 10;
  }));
  await choose("DeepSeek Harness");
  await page.getByText(/此聊天不支持图片/).waitFor();
  assert.equal(await page.getByLabel("文字说明").inputValue(), "请对齐此处");
  await page.getByLabel("文字说明").fill("手动补充说明");
  await button("返回标注").click();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(800, 560));
  await page.waitForFunction(() => innerWidth < 800);
  assert.ok(await canvas.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return Math.abs(rect.width / rect.height - el.width / el.height) < 0.01 && rect.width < el.width;
  }));
  await button("预览截图").click();
  assert.equal(await page.getByLabel("文字说明").inputValue(), "手动补充说明");
  assert.ok(await preview.getAttribute("src") === src, "The unchanged preview must survive a pane resize");
  await choose("Flow Mock Chat");
  await button("追加到草稿").click();
  await composer.waitFor();
  assert.equal(await composer.inputValue(), original);
  assert.deepEqual(await attachments(), [...mixed, "网页截图.png"]);
  assert.ok(await page.getByAltText("网页截图.png").getAttribute("src") === src, "The attachment must be the reviewed PNG");
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /not-for-chat|data:image|iVBORw0KGgo/);

  console.log("Checking attachment limits, text-only fallback, closed target and new chat");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1460, 920));
  await press("Control+0");
  await upload.setInputFiles([image("third.png"), image("fourth.png")]);
  await page.getByTitle("移除附件 fourth.png").waitFor();
  await browser.click();
  await capture();
  await button("预览截图").click();
  await choose("Flow Mock Chat");
  await page.getByRole("alert").filter({ hasText: "最多 4 张图片" }).waitFor();
  assert.ok(await button("追加到草稿").isDisabled());
  await choose("DeepSeek Harness");
  assert.ok(await button("仅带入文字").isDisabled());
  await page.getByLabel("文字说明").fill("只描述选区");
  await button("仅带入文字").click();
  await composer.waitFor();
  assert.equal(await composer.inputValue(), "纯文字原稿\n\n只描述选区");
  assert.deepEqual(await attachments(), ["code.txt"]);
  await tab("Flow Mock Chat").click();
  assert.equal(await composer.inputValue(), original);
  assert.deepEqual(await attachments(), [...mixed, "网页截图.png", "third.png", "fourth.png"]);
  await browser.click();
  await capture();
  await button("预览截图").click();
  await choose("DeepSeek Harness");
  await button("关闭选项卡 DeepSeek Harness Chat").click();
  await page.getByRole("alert").filter({ hasText: "所选聊天已关闭" }).waitFor();
  assert.ok(await button("追加到草稿").isDisabled());
  await select.selectOption("");
  await button("带入新聊天").click();
  await composer.waitFor();
  assert.equal(await composer.inputValue(), "");
  assert.deepEqual(await attachments(), ["网页截图.png"]);
  assert.deepEqual(attempts, []);
  assert.deepEqual(errors, []);
  assert.equal(server.store.getSnapshot().agentSessions.length, 0);
  console.log("Flow webview screenshot checks passed");
} catch (error) {
  console.error(errors, await page?.locator(".screenshot-picker, [role=alert]").allTextContents().catch(() => []));
  throw error;
} finally {
  await app?.close().catch(() => {});
  fixture.closeAllConnections();
  await new Promise(resolve => fixture.close(resolve));
  await server.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
