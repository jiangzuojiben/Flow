import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const queueRequestIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function assertQueueCommand(commands, sessionId, prompt, images) {
  assert.equal(commands.length, 1);
  const [command] = commands;
  const requestId = command?.operation?.requestId;
  assert.equal(typeof requestId, "string");
  assert.match(requestId, queueRequestIdPattern);
  assert.deepEqual(command, {
    type: "session.queue", sessionId, operation: { action: "add", requestId, prompt, images },
  });
}

// Suspend one real IndexedDB callback. Record any put or publication issued
// when the old code resumes after consent has already been withdrawn.
export function holdDraftWrite(phase) {
  const put = IDBObjectStore.prototype.put;
  const open = indexedDB.open.bind(indexedDB);
  const resume = () => {
    window.latePuts = 0;
    window.draftWrites = [];
  };
  const hold = (target, name) => target.addEventListener(name, event => {
    event.stopImmediatePropagation();
    window.releaseDraft = () => {
      resume();
      target["on" + name].call(target, event);
    };
  }, { once: true });
  if (phase === "open") indexedDB.open = (...args) => {
    const req = open(...args);
    if (args[0] === "flow.prompt-attachments.v1") {
      indexedDB.open = open;
      hold(req, "success");
    }
    return req;
  };
  IDBObjectStore.prototype.put = function (...args) {
    const request = put.apply(this, args);
    if (this.transaction.db.name === "flow.prompt-attachments.v1") {
      if (phase === "commit" && !window.releaseDraft) hold(this.transaction, "complete");
      if (window.latePuts !== undefined) window.latePuts++;
      if (phase === "transaction" && !window.releaseDraft) request.addEventListener("success", () => {
        // Keep the first put's transaction open with read-only requests
        // until the setting is off. Bound it even if the test fails.
        let paused = true;
        const deadline = performance.now() + 15000;
        const wait = () => {
          if (paused && performance.now() < deadline) this.get("test-hold").onsuccess = wait;
        };
        window.releaseDraft = () => {
          if (performance.now() >= deadline) throw new Error("Test transaction expired");
          paused = false;
          resume();
        };
        wait();
      });
    }
    return request;
  };
}

export async function checkDraftOptOut({ open, cancel, close, projects, png, composer, button, project,
  toggle, settle, canLeave, stored, copies, queue, initialQueue }) {
  const first = "A0123456789abcde";
  const second = "乙".repeat(524288 - first.length);
  const small = readFileSync("apps/desktop/src/assets/agents/kiro.png");
  const setting = "同时保留草稿附件";
  const note = name => ({ name, mimeType: "text/plain", buffer: Buffer.from("内容-" + name) });
  const image = (name, buffer) => ({ name, mimeType: "image/png", buffer });
  let page;
  const add = async (name, buffer) => {
    await page.getByLabel("选择附件", { exact: true }).setInputFiles([note(name + ".txt"), image(name + ".png", buffer)]);
    await page.getByTitle("移除附件 " + name + ".png").waitFor();
  };
  const settings = async () => {
    await button("Flow 设置").click();
    await button("聊天与输入").click();
    return page.getByRole("switch", { name: setting });
  };
  const verifyDisk = async (baseline, enabled = false) => {
    const [layout, text, index] = await stored();
    assert.equal(JSON.parse(layout).state.prefs.rememberDraftAttachments, enabled);
    assert.equal(text === baseline, true);
    assert.equal(index, null);
    const marker = await page.evaluate(() => JSON.parse(localStorage.getItem("flow.draft-checkpoint.v1")));
    assert.equal(marker.interrupted, false);
    assert.equal(marker.snapshot.workbench === layout, true);
    assert.equal(marker.snapshot.text === text, true);
    assert.equal(marker.snapshot.index, null);
    assert(!/one\.(txt|png)|two\.(txt|png)|digest/.test(JSON.stringify(marker)));
    const saved = JSON.parse(baseline);
    const owners = projects.filter(p => Object.hasOwn(saved, p.session))
      .map(p => [p.session, { kind: "session", worktreeId: p.id }]);
    assert.deepEqual(marker.snapshot.owners, Object.fromEntries(owners));
    assert.deepEqual(queue(), initialQueue);
  };
  const names = () => page.locator(".attachment .attachment-card-name").allTextContents();
  for (const scenario of ["boundary", "single", "overflow", "open", "transaction", "commit", "exit", "cleanup"]) {
    console.log("Checking attachment opt-out", scenario);
    const profile = "opt-out-" + scenario;
    page = await open("", profile);
    await toggle(setting);
    await composer().fill(first);
    await add("one", png);
    await settle();
    const single = scenario === "single";
    if (!single) {
      await project(1);
      await composer().fill(second, { timeout: 60000 });
      await settle();
      await project(0);
      await settle();
    }
    const baseline = (await stored())[1];
    const saved = JSON.parse(baseline);
    assert(saved[projects[0].session] === first && saved[projects[1].session] === (single ? undefined : second));
    assert.equal((await copies()).length, 2);
    const delayed = ["open", "transaction", "commit"].includes(scenario);
    if (delayed || scenario === "exit") {
      await page.evaluate(holdDraftWrite, scenario === "exit" ? "open" : scenario);
      await add("two", small);
      await page.waitForFunction(() => !!window.releaseDraft);
    }
    if (delayed && scenario !== "transaction") {
      assert.equal((await copies()).length, scenario === "open" ? 2 : 3);
      await project(1);
      await composer().press("Control+End");
      await composer().press("y");
      await page.getByText(/已超出本机草稿容量/).first().waitFor();
      await project(0);
    }
    const edit = single ? "甲".repeat(524289) : first + "x";
    if (scenario !== "boundary") {
      if (single) await composer().fill(edit, { timeout: 60000 });
      else {
        await composer().press("Control+End");
        await composer().press("x");
      }
      assert((await composer().inputValue()) === edit);
      await page.getByText(/已超出本机草稿容量/).first().waitFor();
    }
    const control = await settings();
    if (scenario === "cleanup") await page.evaluate(() => {
      const remove = IDBObjectStore.prototype.delete;
      IDBObjectStore.prototype.delete = function (key) {
        const request = remove.call(this, key);
        if (this.transaction.db.name === "flow.prompt-attachments.v1") {
          IDBObjectStore.prototype.delete = remove;
          request.onsuccess = () => this.transaction.abort();
        }
        return request;
      };
    });
    if (scenario === "exit") await page.evaluate(holdDraftWrite, "open");
    await control.click();
    if (scenario === "exit") {
      // Exit without releasing the upload or cleanup. Startup must finish cleanup.
      await close();
    } else {
      assert.equal(await control.isChecked(), false);
      await verifyDisk(baseline);
      if (scenario === "cleanup") {
        const dialog = page.getByRole("dialog");
        const retry = dialog.getByRole("button", { name: "重试清理" });
        await retry.waitFor();
        await dialog.getByText(/已超出本机草稿容量/).waitFor();
        assert.equal((await copies()).length, 2);
        await retry.click();
        await retry.waitFor({ state: "hidden" });
      }
      await button("关闭设置").click();
      if (scenario === "boundary") await settle();
      else await button("重试保存").waitFor();
      if (delayed) {
        await page.evaluate(() => window.releaseDraft());
        // Round-trip through the store after draining the resumed callback.
        await copies();
        assert.deepEqual(await page.evaluate(() => [window.latePuts, window.draftWrites]), [0, []]);
      }
      if (scenario !== "boundary") {
        assert.equal(await page.evaluate(canLeave), false);
        await cancel(edit);
        await button("重试保存").click();
        await page.getByRole("button", { name: "重试保存", disabled: false }).waitFor();
        await verifyDisk(baseline);
        assert.deepEqual(await names(), delayed ? ["one.txt", "one.png", "two.txt", "two.png"] : ["one.txt", "one.png"]);
        if (delayed && scenario !== "transaction") {
          await project(1);
          assert((await composer().inputValue()) === second + "y");
          await project(0);
        }
      }
      assert.deepEqual(await copies(), []);
      if (scenario === "cleanup") {
        await (await settings()).click();
        await button("关闭设置").click();
        await verifyDisk(baseline, true);
        assert.deepEqual(await copies(), []);
        await composer().fill("缩短后重新保存");
        await settle();
        assert.equal((await copies()).length, 2);
        page = await open("", profile);
        assert.equal(await composer().inputValue(), "缩短后重新保存");
        assert.deepEqual(await names(), ["one.txt", "one.png"]);
        await composer().fill(first + "x");
        await page.getByText(/已超出本机草稿容量/).first().waitFor();
        await toggle("在本机保留未发送的文字草稿");
        assert.deepEqual((await stored()).slice(1), [null, null]);
        assert.equal(await page.evaluate(() => localStorage.getItem("flow.draft-checkpoint.v1")), null);
        assert.deepEqual(await copies(), []);
        assert.equal(await composer().inputValue(), first + "x");
        assert.deepEqual(await names(), ["one.txt", "one.png"]);
        assert.deepEqual(queue(), initialQueue);
        continue;
      }
      await close();
    }
    page = await open("", profile);
    await settle();
    await verifyDisk(baseline);
    assert.deepEqual(await copies(), []);
    assert.deepEqual(await names(), []);
    assert.equal(await composer().inputValue(), first);
    if (!single) {
      await project(1);
      assert((await composer().inputValue()) === second);
      await project(0);
    }
    await page.evaluate(() => window.setFault("blocked"));
    await button("加入待发队列").click();
    await page.waitForFunction(() => window.commands.length);
    assertQueueCommand(await page.evaluate(() => window.commands), projects[0].session, first, []);
    assert.deepEqual(queue(), initialQueue);
  }
  console.log("Attachment opt-out passed at 524288 and above, including late writes, exit, retry and intercepted queue contents");
}
