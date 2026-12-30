import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verifyRequest } from "./draft-lifecycle-cases.mjs";
import { holdDraftWrite } from "./draft-opt-out-cases.mjs";

// Installed before the renderer in a disposable profile. Let the real read,
// hash and PNG decode finish, then pause only delivery of the first bitmap.
export function observeDraftRestore(pause) {
  const log = window.restoreLog = { reads: [], puts: [], deleted: [] };
  const decode = window.createImageBitmap.bind(window);
  if (pause) window.createImageBitmap = async (...args) => {
    const bitmap = await decode(...args);
    if (!window.releaseBitmap && args[0]?.type === "image/png" && args[1]?.resizeWidth === 1) {
      log.decoded = [args[0].size, bitmap.width, bitmap.height];
      await new Promise(resolve => { window.releaseBitmap = resolve; });
    }
    return bitmap;
  };
  for (const method of ["get", "put", "delete"]) {
    const original = IDBObjectStore.prototype[method];
    IDBObjectStore.prototype[method] = function (...args) {
      const request = original.apply(this, args);
      const tx = this.transaction;
      if (tx.db.name !== "flow.prompt-attachments.v1") return request;
      if (method === "get") request.addEventListener("success", () => log.reads.push(request.result));
      if (method === "delete") tx.addEventListener("complete", () => log.deleted.push(args[0]));
      if (method === "put") {
        const entry = [args[0].name, "pending"];
        log.puts.push(entry);
        for (const event of ["complete", "abort"]) tx.addEventListener(event, () => { entry[1] = event; });
        if (window.abortNext === args[0].name) {
          window.abortNext = "";
          request.addEventListener("success", () => tx.abort());
        }
      }
      return request;
    };
  }
}

export async function checkDraftRestore(fixtures) {
  const { open, cancel, close, server, projects, png, composer, button, project, toggle, settle, canLeave, copies, stored } = fixtures;
  const optIn = "同时保留草稿附件";
  const text = "原正文\n第二行 🍊", other = "另一个工作区";
  const pair = [
    { name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("原文档\n完整内容 🍊\n") },
    { name: "b.png", mimeType: "image/png", buffer: png },
  ];
  const names = files => files.map(f => f.name);
  const bytes = files => files.map(f => {
    const stored = { name: f.name, delivery: "inline", sizeBytes: f.buffer.length };
    return f.mimeType === "text/plain" ? { ...stored, text: f.buffer.toString() } : {
      ...stored, mediaKind: "image", originalSizeBytes: f.buffer.length, text: "",
      image: { name: f.name, mime: f.mimeType, base64: f.buffer.toString("base64") },
    };
  });
  const ordered = files => files.sort((a, b) => a.name.localeCompare(b.name));
  let page;
  const attach = async files => {
    await page.getByLabel("选择附件", { exact: true }).setInputFiles(files);
    await page.getByTitle("移除附件 " + files.at(-1).name).waitFor();
  };
  const configure = async enabled => {
    await button("Flow 设置").click();
    await button("隐私与安全").click();
    const control = page.getByRole("switch", { name: optIn });
    assert.equal(await control.isChecked(), !enabled);
    await control.click();
    assert.equal(await control.isChecked(), enabled);
    await button("关闭设置").click();
  };
  const log = () => page.evaluate(() => window.restoreLog);
  const verifyDisk = async (enabled, body, files) => {
    const [workbench, saved, index] = await stored();
    assert.equal(JSON.parse(workbench).state.prefs.rememberDraftAttachments, enabled);
    assert.deepEqual(JSON.parse(saved), { [projects[0].session]: body, [projects[1].session]: other });
    const checkpoint = await page.evaluate(() => JSON.parse(localStorage.getItem("flow.draft-checkpoint.v1")));
    assert.equal(checkpoint.interrupted, false);
    assert.deepEqual(checkpoint.snapshot, { workbench, text: saved, index, owners: Object.fromEntries(
      projects.slice(0, 2).map(p => [p.session, { kind: "session", worktreeId: p.id }])) });
    if (files.length) {
      const slots = JSON.parse(index);
      assert.deepEqual(Object.keys(slots), [projects[0].session]);
      assert.deepEqual(names(slots[projects[0].session]), names(files));
    } else assert.equal(index, null);
    assert.deepEqual(ordered(await copies()), bytes(files));
  };
  const release = async () => {
    await page.evaluate(() => window.releaseBitmap());
    await page.locator(".attachment strong").filter({ hasText: "恢复中" }).first().waitFor({ state: "hidden" });
  };
  const modes = ["before", "during", "after", "off", "repeat", "remove", "replace",
    "retry", "overflow", "publish", "commit", "revoke", "held", "discard"];
  for (const mode of modes) {
    console.log("Checking a delayed cold draft decode", mode);
    const profile = "decode-" + mode;
    let body = text, files = pair;
    page = await open("", profile);
    await toggle(optIn);
    await project(1);
    await composer().fill(other);
    await project(0);
    await composer().fill(body);
    await attach(files);
    await settle();
    await verifyDisk(true, body, files);
    await close();
    page = await open("decode", profile);
    const paused = await log();
    assert.deepEqual(paused.decoded, [png.length, 1, 1]);
    assert.deepEqual(ordered(paused.reads), bytes(pair));
    assert.deepEqual(await page.locator(".attachment strong").allTextContents(), ["恢复中", "恢复中"]);
    assert.equal(await button("加入待发队列").isDisabled(), true);
    if (mode === "before") await release();
    await configure(false);
    await settle();
    await verifyDisk(false, body, []);
    assert.equal((await log()).deleted.length, 2);
    const delivered = ["before", "during", "off", "publish"].includes(mode);
    if (delivered && mode !== "before") await release();
    assert.deepEqual((await log()).puts, []);
    let enabled = mode !== "off";
    if (mode === "publish") await page.evaluate(() => window.setFault("publish"));
    if (enabled) await configure(true);
    if (mode === "publish") {
      await button("重试保存").waitFor();
      assert.equal(await page.evaluate(canLeave), false);
      assert.deepEqual(ordered(await copies()), bytes(pair));
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("flow.draft-checkpoint.v1")).interrupted), true);
      await cancel(body);
      await page.evaluate(() => window.setFault(""));
      await button("重试保存").click();
    }
    if (!delivered) {
      const warning = page.getByRole("alert").filter({ hasText: /草稿附件正在恢复/ });
      await warning.waitFor();
      await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
      assert.equal(await page.evaluate(canLeave), false);
      if (mode === "after" || mode === "discard") await cancel(body);
      if (mode === "discard") {
        await close();
        page = await open("observe", profile);
        assert.equal(await composer().inputValue(), body);
        assert.deepEqual(await copies(), []);
        assert.deepEqual(await page.locator(".attachment strong").allTextContents(), ["缺失", "缺失"]);
        assert.equal(await button("加入待发队列").isDisabled(), true);
        await composer().press("Control+Enter");
        assert.deepEqual(await page.evaluate(() => window.commands), []);
        await close();
        continue;
      }
      if (mode === "repeat") {
        await composer().fill(body = "恢复时改写正文");
        await configure(false);
        await settle();
        await verifyDisk(false, body, []);
        await configure(true);
        await warning.waitFor();
        await project(1);
        assert.equal(await composer().inputValue(), other);
        assert.equal(await page.locator(".attachment").count(), 0);
        await project(0);
      }
      if (mode === "remove") {
        await page.getByTitle("移除附件 a.txt").click();
        files = [pair[1]];
      }
      if (mode === "replace") {
        await page.getByTitle("移除附件 b.png").click();
        const next = { ...pair[1], buffer: readFileSync("apps/desktop/src/assets/agents/kiro.png") };
        await attach([next]);
        files = [pair[0], next];
        await page.waitForFunction(() => window.restoreLog.puts[0]?.[1] === "complete");
      }
      if (mode === "retry" || mode === "overflow") await page.evaluate(() => { window.abortNext = "b.png"; });
      if (mode === "overflow") {
        await project(1);
        await composer().fill("超".repeat(524289));
        await page.getByText(/已超出本机草稿容量/).first().waitFor();
        await project(0);
      }
      if (mode === "commit" || mode === "revoke") await page.evaluate(holdDraftWrite, "commit");
      if (mode === "held") {
        // A temporary snapshot loses the owner just before the bitmap arrives.
        // The result stays private, with no second read or upload under B.
        await project(1);
        const snapshot = server.store.getSnapshot;
        try {
          server.store.getSnapshot = function () {
            const result = snapshot.call(this);
            result.agentSessions = result.agentSessions.filter(s => s.id !== projects[0].session);
            return result;
          };
          server.store.appendEvent("test.snapshot", "missing", {});
          await page.getByText(/已单独隔离/).waitFor();
          await release();
          await settle();
          await verifyDisk(true, body, []);
          assert.deepEqual((await log()).puts, []);
          assert.equal(await composer().inputValue(), other);
          assert.equal(await page.locator(".attachment").count(), 0);
        } finally { server.store.getSnapshot = snapshot; }
        server.store.appendEvent("test.snapshot", "returned", {});
        await page.getByText(/已单独隔离/).waitFor({ state: "hidden" });
        await project(0);
        await page.locator(".attachment img").waitFor();
      } else await release();
      if (mode === "commit" || mode === "revoke") {
        await page.waitForFunction(() => !!window.releaseDraft);
        assert.equal(await page.evaluate(canLeave), false);
        await cancel(body);
        if (mode === "revoke") {
          enabled = false;
          await configure(false);
        }
        await page.evaluate(() => window.releaseDraft());
      }
      if (mode === "retry" || mode === "overflow") {
        await button("补回附件 b.png").waitFor();
        assert.deepEqual(await copies(), bytes([pair[0]]));
        assert.equal(await page.evaluate(canLeave), false);
        await cancel(body);
        await button("重试保存").click();
      }
    }
    if (mode === "overflow") {
      await page.waitForFunction(() => window.restoreLog.puts.length === 3 && window.restoreLog.puts[2][1] === "complete");
      await page.getByText(/部分草稿附件未保存/).waitFor({ state: "hidden" });
      await page.getByText(/已超出本机草稿容量/).first().waitFor();
      assert.equal(await page.evaluate(canLeave), false);
    } else await settle();
    assert.deepEqual(await page.locator(".attachment .attachment-card-name").allTextContents(), names(files));
    assert.equal(await page.locator(".attachment img").getAttribute("src"), "data:image/png;base64," + files.at(-1).buffer.toString("base64"));
    if (!enabled) files = [];
    const events = await log();
    const puts = names(files).map(name => [name, "complete"]);
    if (mode === "replace") puts.reverse();
    if (mode === "retry" || mode === "overflow") puts.splice(1, 0, ["b.png", "abort"]);
    if (mode === "revoke") puts.push(["a.txt", "complete"]);
    assert.deepEqual(events.puts, puts);
    assert.deepEqual(ordered(events.reads), bytes(pair));
    assert.equal(events.deleted.length, mode === "revoke" ? 3 : 2);
    if (mode !== "overflow") assert.equal(await page.getByRole("alert").count(), 0);
    assert.deepEqual(await page.evaluate(() => window.commands), []);
    await verifyDisk(enabled, body, files);
    await close();
    page = await open("observe", profile);
    await settle();
    assert.deepEqual(ordered((await log()).reads), bytes(files));
    assert.deepEqual((await log()).puts, []);
    await verifyDisk(enabled, body, files);
    await project(1);
    assert.equal(await composer().inputValue(), other);
    assert.equal(await page.locator(".attachment").count(), 0);
    await project(0);
    assert.equal(await composer().inputValue(), body);
    assert.deepEqual(await page.locator(".attachment .attachment-card-name").allTextContents(), names(files));
    await verifyRequest(page, fixtures, body, files);
    await close();
  }
}
