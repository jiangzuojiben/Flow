// Run after npm run build. Private Electron profile, temporary project, paused mock queue.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

const root = mkdtempSync(join(tmpdir(), "flow-draft-"));
const project = join(root, "Project");
mkdirSync(project);
const reservation = createServer();
const port = await bindTestPort(reservation);
await new Promise(resolve => reservation.close(resolve));
const server = await createFlowServer({ port, dataDir: join(root, "runtime") });
let app;
try {
  const run = server.executeCommand;
  const { mainWorktree } = await run({ type: "project.import", repoPath: project });
  const { session } = await run({ type: "session.create", worktreeId: mainWorktree.id, providerId: "mock", policy: "plan_readonly" });
  const png = readFileSync("apps/desktop/public/flow.png");
  const image = { name: "example.png", mimeType: "image/png", buffer: png };
  const note = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
  const files = [note("first.txt", "开头"), image, note("last.txt", "结尾")];
  const queue = () => server.store.db.prepare("SELECT * FROM queued_prompts ORDER BY position").all();
  await run({ type: "session.queue", sessionId: session.id, operation: { action: "add", prompt: "已排队",
    images: [{ name: "queued.png", mime: "image/png", base64: png.toString("base64") }] } });
  const original = queue();
  assert.equal(original[0].paused, 1);
  const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({ executablePath: electronPath, env,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile"),
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] });
  const page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
  const button = name => page.getByRole("button", { name, exact: true });
  const composer = page.getByLabel("聊天输入框");
  const attach = page.getByLabel("选择附件", { exact: true });
  const chips = page.locator(".attachment-list .attachment .attachment-card-name");
  const settled = () => page.waitForFunction(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  const reload = async () => {
    await page.reload();
    await composer.waitFor();
    await button("加入待发队列").waitFor();
    await page.locator(".attachment strong").filter({ hasText: "恢复中" }).first().waitFor({ state: "hidden" });
    // Request a frame from the hidden test window after each navigation.
    await app.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    });
  };
  const settings = async section => {
    await button("Flow 设置").click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await dialog.waitFor();
    await dialog.getByRole("button", { name: section, exact: true }).click();
  };
  const saveFiles = page.getByRole("switch", { name: "同时保留草稿附件" });
  const saveText = page.getByRole("switch", { name: "在本机保留未发送的文字草稿" });
  const copies = action => page.evaluate(action => new Promise((resolve, reject) => {
    const name = "flow.prompt-attachments.v1";
    const request = indexedDB.open(name);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("files", "readwrite");
      const store = tx.objectStore("files");
      if (action === "damage") {
        const slots = Object.values(JSON.parse(localStorage.getItem(name)))[0];
        store.delete(slots[0].key);
        store.put({ name: "example.png", text: "", image: {
          name: "example.png", mime: "image/png", base64: "A".repeat(slots[1].length),
        } }, slots[1].key);
      }
      const count = store.count();
      tx.oncomplete = () => { db.close(); resolve(count.result); };
      tx.onabort = () => reject(tx.error);
    };
  }), action);
  const repair = async (name, file) => {
    const picker = page.waitForEvent("filechooser");
    await button("补回附件 " + name).click();
    await (await picker).setFiles(file);
    await page.getByTitle("移除附件 " + file.name).waitFor();
  };
  await composer.fill("保留正文");
  await attach.setInputFiles(files);
  await page.getByTitle("移除附件 last.txt").waitFor();
  await settled();
  assert.equal(await page.evaluate(() => localStorage.getItem("flow.prompt-attachments.v1")), null);
  await reload();
  assert.equal(await composer.inputValue(), "保留正文");
  assert.equal(await chips.count(), 0);
  await settings("聊天与输入");
  assert.equal(await saveFiles.isChecked(), false);
  await saveFiles.click();
  await button("关闭设置").click();
  await attach.setInputFiles(files);
  await page.getByTitle("移除附件 last.txt").waitFor();
  await settled();
  await reload();
  assert.deepEqual(await chips.allTextContents(), files.map(f => f.name));
  assert.equal(await page.locator(".attachment img").getAttribute("src"), "data:image/png;base64," + png.toString("base64"));
  assert.equal(await copies("damage"), 2);
  await reload();
  assert.equal(await page.getByText("缺失", { exact: true }).count(), 2);
  assert.equal(await page.locator(".attachment-list").evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert(await button("加入待发队列").isDisabled());
  await composer.press("Enter");
  assert.deepEqual(queue(), original);
  await page.getByTitle("移除附件 first.txt").click();
  await repair("example.png", { ...image, name: "new.png" });
  await settled();
  await reload();
  assert.deepEqual(await chips.allTextContents(), ["new.png", "last.txt"]);

  // Simulate an individual write refused at transaction commit.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args);
      if (args[0].name === "full.txt") this.transaction.abort();
      return request;
    };
  });
  await attach.setInputFiles([note("full.txt", "容量"), note("ok.txt", "成功")]);
  await page.getByText("未保存", { exact: true }).waitFor();
  assert.equal(await copies(), 3);
  assert.equal(await page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true }))), false);
  await reload();
  await repair("full.txt", note("fixed.txt", "补回"));
  await settled();
  assert.deepEqual(await chips.allTextContents(), ["new.png", "last.txt", "fixed.txt", "ok.txt"]);
  const refuseWrites = key => page.evaluate(target => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === target) throw new DOMException("full", "QuotaExceededError");
      set.call(this, key, value);
    };
    window.restoreWrites = () => { Storage.prototype.setItem = set; };
  }, key);
  await refuseWrites("flow.prompt-text.v1");
  await composer.fill("更新正文");
  await page.getByText(/草稿保存失败/).waitFor();
  assert.equal(await composer.inputValue(), "更新正文");
  await page.evaluate(() => window.restoreWrites());
  await button("重试保存").click();
  await settled();
  await reload();
  assert.equal(await composer.inputValue(), "更新正文");
  assert.deepEqual(queue(), original);
  await button("加入待发队列").click();
  await page.locator(".queued-row").nth(1).waitFor();
  const queued = queue();
  assert.match(queued[1].content, /更新正文.*结尾.*补回.*成功/s);
  assert.equal(JSON.parse(queued[1].images_json)[0].base64, png.toString("base64"));
  await settled();
  assert.equal(await copies(), 0);
  await composer.fill("关闭保存仍保留当前输入");
  await refuseWrites("flow.prompt-attachments.v1");
  await attach.setInputFiles(files);
  await button("补回附件 first.txt").waitFor();
  await page.evaluate(() => window.restoreWrites());
  await button("重试保存").click();
  await settled();
  await settings("隐私与安全");
  await page.evaluate(() => {
    const remove = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (key) {
      if (key === "flow.prompt-attachments.v1") throw new DOMException("read-only", "SecurityError");
      remove.call(this, key);
    };
    window.restoreRemovals = () => { Storage.prototype.removeItem = remove; };
  });
  await saveFiles.click();
  const retryCleanup = page.getByRole("dialog").getByRole("button", { name: "重试清理" });
  await retryCleanup.waitFor();
  await page.evaluate(() => window.restoreRemovals());
  await retryCleanup.click();
  await settled();
  assert.equal(await copies(), 0);
  assert.ok(await page.evaluate(() => localStorage.getItem("flow.prompt-text.v1")));
  await saveFiles.click();
  await settled();
  assert.equal(await copies(), 3);
  await saveText.click();
  await button("关闭设置").click();
  await settled();
  assert.equal(await copies(), 0);
  assert.equal(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("flow.prompt-")).length), 0);
  assert.equal(await composer.inputValue(), "关闭保存仍保留当前输入");
  assert.deepEqual(await chips.allTextContents(), files.map(f => f.name));
  await reload();
  assert.equal(await composer.inputValue(), "");
  assert.equal(await chips.count(), 0);
  assert.deepEqual(queue(), queued);
  assert.equal(server.store.getAgentSession(session.id).policy, "plan_readonly");
  assert.deepEqual(errors, []);
  console.log("Draft opt-in, recovery, quota, retry, cleanup and queue isolation passed");
} finally {
  await app?.close().catch(() => {});
  await server.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 });
}
