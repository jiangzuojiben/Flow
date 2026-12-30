// Cold launches of the built app, including failures before the first renderer import.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";
import { checkCommittedDrafts, interceptDraftCommands } from "./draft-commit-cases.mjs";
import { observeDraftRestore } from "./draft-restore-cases.mjs";

// Installed only in the temporary build. Leave unrelated storage keys alone.
function inject(fault) {
  const workbench = "flow.workbench.v1";
  const text = "flow.prompt-text.v1";
  const index = "flow.prompt-attachments.v1";
  const checkpoint = "flow.draft-checkpoint.v1";
  const { getItem, setItem, removeItem } = Storage.prototype;
  const read = key => getItem.call(localStorage, key);
  window.inspectDrafts = () => [workbench, text, index].map(read);
  if (fault === "free") {
    for (const name of Object.keys(localStorage)) if (name.startsWith("quota-fill-")) removeItem.call(localStorage, name);
  }
  window.quotaErrors = [];
  window.draftWrites = [];
  window.setFault = next => { fault = next; };
  Storage.prototype.getItem = function (key) {
    if (key === workbench && fault === "once") {
      fault = "";
      throw new DOMException("unavailable", "SecurityError");
    }
    if (key === workbench && fault === "parse") return "{";
    if (key === workbench && fault === "absent") return null;
    if (key === text && fault === "text") return "{";
    if (key === workbench && fault === "swap") {
      const value = JSON.parse(read(key));
      const layouts = value.state.layouts;
      const [a, b] = Object.keys(layouts);
      [layouts[a], layouts[b]] = [layouts[b], layouts[a]];
      return JSON.stringify(value);
    }
    if (key === workbench && (fault === "layout" || fault === "prefs")) {
      const value = JSON.parse(read(key));
      if (fault === "layout") value.state.layouts = {};
      else delete value.state.prefs.rememberDraftAttachments;
      return JSON.stringify(value);
    }
    if ((fault === "blocked" && [workbench, text, index].includes(key)) || (fault === "index" && key === index))
      throw new DOMException("unavailable", "SecurityError");
    return getItem.call(this, key);
  };
  for (const [name, method] of Object.entries({ setItem, removeItem })) {
    Storage.prototype[name] = function (key, ...args) {
      if ([workbench, text, index, checkpoint].includes(key)) window.draftWrites.push([name, key]);
      if ((fault === "blocked" && [workbench, text, index, checkpoint].includes(key)) ||
          (fault === "prepare" && key === checkpoint && JSON.parse(args[0]).interrupted) ||
          (fault === "publish" && key === checkpoint && !JSON.parse(args[0]).interrupted) ||
          (fault === "body" && key === text) ||
          (fault === "commit" && key === index) || (fault === "preferences" && key === workbench))
        throw new DOMException("unavailable", "SecurityError");
      // Simulate a concurrent writer replacing our index before IndexedDB opens.
      if (fault === "stale" && key === index) return;
      try { return method.call(this, key, ...args); }
      catch (error) {
        if (error.name === "QuotaExceededError") window.quotaErrors.push(key);
        throw error;
      }
    };
  }
}

const root = mkdtempSync(join(tmpdir(), "flow-draft-cold-"));
// The cold copy has no parent node_modules. Link only the actual external
// updater module so it loads the same code as the normal desktop build.
const requireDesktop = createRequire(resolve("apps/desktop/package.json"));
const updater = join(root, "node_modules", "electron-updater");
mkdirSync(dirname(updater));
symlinkSync(dirname(requireDesktop.resolve("electron-updater/package.json")), updater, "junction");
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(root, "runtime") });
let app, page;
try {
  for (const folder of ["dist", "dist-electron"]) cpSync("apps/desktop/" + folder, join(root, folder), { recursive: true });
  const index = join(root, "dist", "index.html");
  const html = readFileSync(index, "utf8");
  const projects = [];
  for (const name of ["First", "Second"]) {
    const repoPath = join(root, name);
    mkdirSync(repoPath);
    const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath });
    const { session } = await server.executeCommand({ type: "session.create", worktreeId: mainWorktree.id,
      providerId: "mock", policy: "plan_readonly", title: name });
    projects.push({ id: mainWorktree.id, session: session.id });
  }
  const png = readFileSync("apps/desktop/public/flow.png");
  await server.executeCommand({ type: "session.queue", sessionId: projects[0].session, operation: {
    action: "add", prompt: "保留待发项", images: [{ name: "queued.png", mime: "image/png", base64: png.toString("base64") }],
  } });
  const queue = () => server.store.db.prepare("SELECT * FROM queued_prompts ORDER BY position").all();
  const initialQueue = queue();
  const errors = [];
  const composer = () => page.getByLabel("聊天输入框");
  const button = name => page.getByRole("button", { name, exact: true });
  const project = i => page.locator('[data-worktree="' + projects[i].id + '"]').click();
  const stored = () => page.evaluate(() => window.inspectDrafts());
  const canLeave = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  const settle = () => page.waitForFunction(canLeave, undefined, { polling: 60 });
  const copies = () => page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open("flow.prompt-attachments.v1");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("files");
      const all = tx.objectStore("files").getAll();
      tx.oncomplete = () => { db.close(); resolve(all.result); };
      tx.onabort = () => reject(tx.error);
    };
  }));
  const launch = async (fault = "", profile = "profile") => {
    await app?.close();
    const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.FLOW_RENDERER_URL;
    delete env.FLOW_SMOKE_TEST;
    const observer = fault === "decode" || fault === "observe" ? `(${observeDraftRestore.toString()})(${fault === "decode"});` : "";
    writeFileSync(index, html.replace("<head>", () =>
      `<head><script>${observer}(${inject.toString()})(${JSON.stringify(fault)});(${interceptDraftCommands.toString()})();</script>`));
    app = await electron.launch({ executablePath: electronPath, env, timeout: 25_000, args: [
      join(root, "dist-electron", "main.cjs"), "--user-data-dir=" + join(root, profile),
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    ] });
    page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    page.on("pageerror", e => errors.push(e.message));
    await composer().waitFor();
    if (fault === "decode") await page.waitForFunction(() => !!window.releaseBitmap);
    else await page.locator(".attachment strong").filter({ hasText: "恢复中" }).first().waitFor({ state: "hidden" });
    await app.evaluate(async ({ BrowserWindow }) => {
      await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    });
    return { app, page };
  };
  const toggle = async name => {
    await button("Flow 设置").click();
    await button("聊天与输入").click();
    await page.getByRole("switch", { name }).click();
    await button("关闭设置").click();
    await settle();
  };
  const restored = async () => {
    await page.getByTitle("移除附件 b.png").waitFor();
    await page.locator(".attachment img").waitFor();
    assert.equal(await composer().inputValue(), "原正文");
    assert.deepEqual(await page.locator(".attachment .attachment-card-name").allTextContents(), ["a.txt", "b.png"]);
    assert.equal(await page.locator(".attachment img").getAttribute("src"), "data:image/png;base64," + png.toString("base64"));
    assert.deepEqual(queue(), initialQueue);
  };
  await launch();
  await toggle("同时保留草稿附件");
  await project(1);
  await composer().fill("另一个工作区");
  await project(0);
  await composer().fill("原正文");
  await page.getByLabel("选择附件", { exact: true }).setInputFiles([
    { name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("原附件") },
    { name: "b.png", mimeType: "image/png", buffer: png },
  ]);
  await page.getByTitle("移除附件 b.png").waitFor();
  await settle();
  await launch();
  await restored();
  await settle();
  const baseline = await stored();
  const files = await copies();
  assert.equal(files.length, 2);
  assert(files.some(file => file.text === "原附件"));
  for (const fault of ["once", "parse", "layout", "swap", "prefs", "absent", "blocked", "text", "index"]) {
    console.log("Checking failed cold read", fault);
    await launch(fault);
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    const leaving = await page.evaluate(canLeave);
    assert.deepEqual(await page.evaluate(() => window.draftWrites), []);
    assert.deepEqual((await stored()).map((value, i) => value === baseline[i]), [true, true, true]);
    assert.deepEqual(await copies(), files);
    assert.equal(leaving, false);
    await button("重试读取").click();
    if (fault !== "once") {
      await button("重试读取").waitFor();
      assert.deepEqual(await page.evaluate(() => window.draftWrites), []);
      assert.deepEqual(await stored(), baseline);
      assert.deepEqual(await copies(), files);
    } else {
      await settle();
      await restored();
    }
    await launch();
    await restored();
    await settle();
  }
  await launch("blocked");
  await composer().fill("新输入");
  await page.getByLabel("选择附件", { exact: true }).setInputFiles([
    { name: "new.txt", mimeType: "text/plain", buffer: Buffer.from("新附件") },
  ]);
  await page.getByTitle("移除附件 new.txt").waitFor();
  await project(1);
  await project(0);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  assert.equal(await page.evaluate(canLeave), false);
  assert.deepEqual(await page.evaluate(() => window.draftWrites), []);
  assert.deepEqual(await stored(), baseline);
  assert.deepEqual(await copies(), files);
  await button("Flow 设置").click();
  await button("聊天与输入").click();
  assert.equal(await page.getByRole("switch", { name: "在本机保留未发送的文字草稿" }).count(), 0);
  await page.getByRole("dialog").getByRole("button", { name: "重试读取" }).click();
  await button("关闭设置").click();
  // Read access can return before the recovered layout can be committed.
  await page.evaluate(() => window.setFault("preferences"));
  await button("重试读取").click();
  await button("重试保存").waitFor();
  assert.equal(await composer().inputValue(), "新输入");
  assert.equal(await page.evaluate(canLeave), false);
  assert.deepEqual(await stored(), baseline);
  assert.deepEqual(await copies(), files);
  await page.evaluate(() => window.setFault(""));
  await button("重试保存").click();
  await settle();
  assert.equal(await composer().inputValue(), "新输入");
  assert.deepEqual(await page.locator(".attachment .attachment-card-name").allTextContents(), ["new.txt"]);
  const combined = await copies();
  assert.equal(combined.length, 3);
  assert(combined.some(file => file.text === "新附件"));
  await page.getByRole("tab", { name: "已恢复的草稿" }).click();
  await restored();
  await project(1);
  assert.equal(await composer().inputValue(), "另一个工作区");
  assert.equal(await page.locator(".attachment").count(), 0);
  await project(0);
  await launch();
  await restored();
  await page.getByRole("tab", { name: "First", exact: true }).click();
  assert.equal(await composer().inputValue(), "新输入");
  assert.deepEqual(await page.locator(".attachment .attachment-card-name").allTextContents(), ["new.txt"]);
  await page.getByRole("tab", { name: "已恢复的草稿" }).click();
  for (const fault of ["commit", "stale"]) {
    console.log("Checking uncommitted index", fault);
    await page.evaluate(value => window.setFault(value), fault);
    const oldIndex = (await stored())[2];
    await page.getByTitle("移除附件 a.txt").click();
    await button("重试保存").waitFor();
    assert.equal(await page.evaluate(canLeave), false);
    assert.equal((await stored())[2], oldIndex);
    assert.deepEqual(await copies(), combined);
    await launch();
    await restored();
  }
  const previous = await stored();
  await page.evaluate(() => window.setFault("preferences"));
  await button("Flow 设置").click();
  await button("聊天与输入").click();
  await page.getByRole("switch", { name: "在本机保留未发送的文字草稿" }).click();
  await page.getByRole("dialog").getByText(/未能保存设置和标签页/).waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  assert.equal(await page.evaluate(canLeave), false);
  assert.deepEqual(await stored(), previous);
  assert.deepEqual(await copies(), combined);
  await launch();
  await restored();
  await toggle("在本机保留未发送的文字草稿");
  assert.deepEqual((await stored()).slice(1), [null, null]);
  assert.equal(await page.evaluate(() => localStorage.getItem("flow.draft-checkpoint.v1")), null);
  assert.deepEqual(await copies(), []);
  assert.deepEqual(queue(), initialQueue);
  assert.deepEqual(errors, []);
  console.log("Cold read failures, retry, workspace isolation, failed index commit and opt-out passed");
  // Keep the hidden test window, but exercise the production close handler
  // with explicit Cancel / Discard answers instead of the E2E auto-discard.
  const main = join(root, "dist-electron", "main.cjs");
  const code = readFileSync(main, "utf8");
  const testGuard = "skipConfirm: isWindowTest || isSmokeTest";
  assert.equal(code.split(testGuard).length, 2, "Expected one close guard in the test build");
  writeFileSync(main, code.replace(testGuard, "skipConfirm: false"));
  await checkCommittedDrafts({
    launch, closed: () => { app = undefined; }, server, root, projects, png, composer, button, project, toggle,
    stored, settle, canLeave, copies, restored, queue, initialQueue,
  });
  assert.equal(server.store.getAgentSession(projects[0].session).policy, "plan_readonly");
  assert.deepEqual(errors, []);
} finally {
  await app?.close().catch(() => {});
  await server.close();
  unlinkSync(updater);
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 });
}
