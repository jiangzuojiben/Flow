import assert from "node:assert/strict";
import { statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { checkDraftOptOut } from "./draft-opt-out-cases.mjs";
import { checkDraftRetries, checkDraftOwners } from "./draft-lifecycle-cases.mjs";
import { checkDraftRestore } from "./draft-restore-cases.mjs";

// Installed in the temporary renderer before any application code. Inspect
// the actual serialized command, without ever dispatching a chat or queue item.
export function interceptDraftCommands() {
  const fetch = window.fetch;
  window.commands = [];
  window.fetch = (url, init) => {
    if (String(url).endsWith("/api/command") && init?.body) {
      const cmd = JSON.parse(init.body);
      if (cmd.type === "session.create") {
        window.creation = cmd;
        return Promise.resolve(Response.json({ ok: true, result: { session: { id: "offline-session" } } }));
      }
      if (["session.queue", "session.send", "team.room.send"].includes(cmd.type)) {
        window.commands.push(cmd);
        return Promise.resolve(Response.json({ ok: false, error: "离线检查已截获请求" }));
      }
    }
    return fetch(url, init);
  };
}

// Exercise Chromium's own quota in a disposable profile. Cap filler at
// 128 MiB of repeated characters and leave the system volume well alone.
async function reserveSpace(page, remaining) {
  const fs = statfsSync(tmpdir());
  assert(fs.bavail * fs.bsize > 512 * 1024 * 1024);
  await page.evaluate(space => {
    const chunk = 1024 * 1024;
    const fill = (key, size) => {
      try { localStorage.setItem("quota-fill-" + key, "文".repeat(size)); return true; }
      catch (error) {
        if (error.name !== "QuotaExceededError") throw error;
        return false;
      }
    };
    let n = 0;
    while (n < 64 && fill(n, chunk)) n++;
    if (n === 64) throw new Error("Temporary profile exceeded the bounded quota probe");
    let lo = 0, hi = chunk;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (fill(n, mid)) lo = mid;
      else hi = mid;
    }
    if (!fill(n, lo - space)) throw new Error("Could not reserve test space");
    window.quotaErrors = [];
  }, remaining);
}

export async function checkCommittedDrafts(fixtures) {
  const { launch, closed, projects, png, composer, button, project, toggle,
    stored, settle, canLeave, copies, restored, queue, initialQueue } = fixtures;
  let app, page, profile = "versions";
  const open = async (fault = "", name = profile) => {
    ({ app, page } = await launch(fault, name));
    await app.evaluate(({ dialog }) => {
      globalThis.answers = [];
      dialog.showMessageBoxSync = (_win, options) => {
        globalThis.buttons = options.buttons;
        return globalThis.answers.shift() ?? 1;
      };
    });
    return page;
  };
  const attach = files => page.getByLabel("选择附件", { exact: true }).setInputFiles(files);
  const note = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
  const image = (name = "b.png") => ({ name, mimeType: "image/png", buffer: png });
  const names = () => page.locator(".attachment span").allTextContents();
  const cancel = async (expected = "新正文") => {
    const buttons = await app.evaluate(({ BrowserWindow }) => new Promise(resolve => {
      const win = BrowserWindow.getAllWindows()[0];
      globalThis.answers.push(0);
      win.webContents.once("will-prevent-unload", () => resolve(globalThis.buttons));
      win.close();
    }));
    assert.deepEqual(buttons, ["取消", "放弃更改"]);
    assert.equal(await composer().inputValue(), expected);
  };
  const close = async (abrupt = false) => {
    const quit = app.waitForEvent("close");
    await app.evaluate(({ BrowserWindow }, abrupt) => {
      globalThis.answers.push(1);
      setTimeout(() => {
        const win = BrowserWindow.getAllWindows()[0];
        if (abrupt) win.destroy();
        else win.close();
      }, 25);
    }, abrupt);
    await quit;
    closed();
  };
  const oldImages = [{ name: "b.png", mime: "image/png", base64: png.toString("base64") }];
  const oldPrompt = "原正文\n\n附件 a.txt\n原附件";
  const assertQueueRequest = async (prompt, images) => {
    // The composer clears optimistically when dispatching. Keep the test
    // profile intact while the request is intercepted and rejected.
    await page.evaluate(() => window.setFault("blocked"));
    await button("加入待发队列").click();
    await page.waitForFunction(() => window.commands.length);
    assert.deepEqual(await page.evaluate(() => window.commands), [{
      type: "session.queue", sessionId: projects[0].session, operation: { action: "add", prompt, images },
    }]);
    assert.deepEqual(queue(), initialQueue);
  };

  await open();
  await toggle("同时保留草稿附件");
  await composer().fill("原正文");
  await attach([note("a.txt", "原附件"), image()]);
  await page.getByTitle("移除附件 b.png").waitFor();
  await settle();
  await open();
  await restored();
  await settle();
  const baseline = await stored(), originalFiles = await copies();
  assert.equal(originalFiles.length, 2);
  let slack;
  for (const fault of ["preferences", "body", "commit", "publish", "native", "abrupt", "retry"]) {
    console.log("Checking interrupted draft version", fault);
    await open("once");
    await composer().fill("新正文");
    if (fault === "body" || fault === "abrupt") {
      await attach([note("new.txt", "新附件")]);
      await page.getByTitle("移除附件 new.txt").waitFor();
    }
    if (fault === "native") await reserveSpace(page, slack);
    else await page.evaluate(f => window.setFault(f), fault === "retry" ? "commit" : fault === "abrupt" ? "publish" : fault);
    await button("重试读取").click();
    await button("重试保存").waitFor();
    await page.getByRole("tab", { name: "已恢复的草稿" }).waitFor();
    if (fault === "abrupt") {
      const staged = await copies();
      assert.equal(staged.length, 3);
      assert.deepEqual(staged.filter(file => file.name !== "new.txt"), originalFiles);
    } else {
      await cancel();
      await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
      assert.equal(await page.evaluate(canLeave), false);
      assert.deepEqual(await copies(), originalFiles);
    }
    if (fault === "publish") {
      // Measure how much room is needed by the first two mirror writes.
      const delta = (await stored()).map((value, i) => value.length - baseline[i].length);
      slack = delta[0] + delta[1] + Math.floor(delta[2] / 2);
      assert(delta[2] > 2 && slack > 0);
    }
    if (fault === "native") {
      assert.deepEqual(await page.evaluate(() => window.quotaErrors), ["flow.prompt-attachments.v1"]);
      assert.deepEqual((await stored()).map((s, i) => s !== baseline[i]), [true, true, false]);
    }
    if (fault === "retry") {
      await page.evaluate(() => window.setFault(""));
      await button("重试保存").click();
      await settle();
      await open();
      assert.equal(await composer().inputValue(), "新正文");
      assert.deepEqual(await names(), []);
      await assertQueueRequest("新正文", []);
      await page.getByRole("tab", { name: "已恢复的草稿" }).click();
      await restored();
      await button("发送").click();
      await page.waitForFunction(() => window.commands.length === 2);
      assert.deepEqual(await page.evaluate(() => window.commands[1]), {
        type: "session.send", sessionId: "offline-session", prompt: oldPrompt, images: oldImages,
      });
      assert.equal(await page.evaluate(() => window.creation.policy), "plan_readonly");
      break;
    }
    await close(fault === "abrupt");
    await open("free");
    await restored();
    await settle();
    assert.deepEqual(await stored(), baseline);
    assert.deepEqual(await copies(), originalFiles);
    await assertQueueRequest(oldPrompt, oldImages);
  }

  console.log("Checking local draft ownership and legacy import");
  profile = "local";
  await open();
  await toggle("同时保留草稿附件");
  for (const i of [0, 1]) {
    await project(i);
    await button("新标签页").click();
    await page.getByText("新建聊天", { exact: true }).click();
    await composer().fill("本地正文" + i);
    await attach([note("local" + i + ".txt", "本地附件" + i), image("local" + i + ".png")]);
    await page.getByTitle("移除附件 local" + i + ".png").waitFor();
    await settle();
  }
  const verifyLocal = async () => {
    for (const i of [1, 0]) {
      await project(i);
      await page.locator(".attachment img").waitFor();
      assert.equal(await composer().inputValue(), "本地正文" + i);
      assert.deepEqual(await names(), ["local" + i + ".txt", "local" + i + ".png"]);
      assert.equal(await page.locator(".attachment img").getAttribute("src"), "data:image/png;base64," + png.toString("base64"));
    }
    await settle();
  };
  await open();
  await verifyLocal();
  const [layout] = await stored(), before = await copies();
  await page.evaluate(() => {
    const key = "flow.workbench.v1";
    const value = JSON.parse(localStorage.getItem(key));
    const [a, b] = Object.values(value.state.layouts).map(l => l.groups[0]);
    const i = a.tabs.findIndex(t => t.kind === "draft"), j = b.tabs.findIndex(t => t.kind === "draft");
    [a.tabs[i], b.tabs[j]] = [b.tabs[j], a.tabs[i]];
    a.active = a.tabs[i].id;
    b.active = b.tabs[j].id;
    localStorage.setItem(key, JSON.stringify(value));
  });
  const swapped = await stored();
  await open();
  await button("重试读取").waitFor();
  for (const i of [0, 1]) {
    await project(i);
    assert.equal(await composer().inputValue(), "");
    assert.deepEqual(await names(), []);
    await composer().fill("临时输入");
    assert(await button(i ? "发送" : "加入待发队列").isDisabled());
    await composer().press("Enter");
    await composer().fill("");
  }
  await button("重试读取").click();
  assert.deepEqual(await page.evaluate(() => window.commands), []);
  assert.deepEqual(await stored(), swapped);
  assert.deepEqual(await copies(), before);
  await page.evaluate(original => localStorage.setItem("flow.workbench.v1", original), layout);
  await button("重试读取").click();
  await verifyLocal();

  // Simulate an installation predating both the checkpoint and file digests.
  await page.evaluate(() => {
    localStorage.removeItem("flow.draft-checkpoint.v1");
    const key = "flow.prompt-attachments.v1";
    const index = JSON.parse(localStorage.getItem(key));
    for (const slot of Object.values(index).flat()) delete slot.digest;
    localStorage.setItem(key, JSON.stringify(index));
  });
  await open();
  await button("核对旧版草稿").click();
  const preview = await page.getByRole("dialog").innerText();
  for (const i of [0, 1]) assert(preview.includes(`本地正文${i} / local${i}.txt、local${i}.png`));
  await button("取消").click();
  assert.deepEqual(await copies(), before);
  assert.equal(await composer().inputValue(), "");
  await button("核对旧版草稿").click();
  await button("确认归属并导入").click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await settle();
  await open();
  for (const i of [1, 0]) {
    await project(i);
    assert.equal(await composer().inputValue(), "本地正文" + i);
    assert.deepEqual(await names(), []);
    await page.getByRole("tab", { name: "旧版草稿附件" }).click();
    await page.locator(".attachment img").waitFor();
    assert.equal(await composer().inputValue(), "");
    assert.deepEqual(await names(), ["local" + i + ".txt", "local" + i + ".png"]);
  }
  assert.deepEqual(await copies(), before);
  assert.deepEqual(queue(), initialQueue);
  // Old text-only installations can verify a server session independently.
  profile = "legacy-text";
  await open();
  await composer().fill("旧版会话文字");
  await settle();
  await page.evaluate(() => localStorage.removeItem("flow.draft-checkpoint.v1"));
  await open();
  await settle();
  assert.equal(await composer().inputValue(), "旧版会话文字");
  assert.equal(await button("核对旧版草稿").count(), 0);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("flow.draft-checkpoint.v1")).snapshot.owners),
    { [projects[0].session]: { worktreeId: projects[0].id, kind: "session" } });
  assert.deepEqual(queue(), initialQueue);
  console.log("Draft versions, native quota, Cancel/Discard, intercepted payloads, ownership and legacy import passed");
  await checkDraftOptOut({ ...fixtures, open, cancel, close });
  await checkDraftRetries({ ...fixtures, open, cancel, close });
  await checkDraftRestore({ ...fixtures, open, cancel, close });
  await checkDraftOwners({ ...fixtures, open, cancel, close });
}
