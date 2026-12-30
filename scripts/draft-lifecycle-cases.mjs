import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertQueueCommand, holdDraftWrite } from "./draft-opt-out-cases.mjs";

const optIn = "同时保留草稿附件";
const original = "原正文\n第二行 🍊";
const large = "乙".repeat(524289);
const pair = (name, png) => [
  { name: name + ".txt", mimeType: "text/plain", buffer: Buffer.from("文档 " + name + "\n内容 🍊\n") },
  { name: name + ".png", mimeType: "image/png", buffer: png },
];
const add = async (page, files) => {
  await page.getByLabel("选择附件", { exact: true }).setInputFiles(files);
  await page.getByTitle("移除附件 " + files.at(-1).name).waitFor();
};
const over = page => page.getByText(/已超出本机草稿容量/).first().waitFor();

// Compare the complete renderer request, including the original image bytes.
// interceptDraftCommands rejects it before any message can reach the server.
export async function verifyRequest(page, { button, server, projects, queue, initialQueue }, body, files, target = 0) {
  const prompt = [body, ...files.filter(f => f.mimeType === "text/plain")
    .map(f => "附件 " + f.name + "\n" + f.buffer.toString("utf8"))].join("\n\n");
  const images = files.filter(f => f.mimeType === "image/png")
    .map(f => ({ name: f.name, mime: f.mimeType, base64: f.buffer.toString("base64") }));
  await page.evaluate(() => window.setFault("blocked"));
  await button(target ? "发送" : "加入待发队列").click();
  await page.waitForFunction(() => window.commands.length);
  const commands = await page.evaluate(() => window.commands);
  if (target) assert.deepEqual(commands, [{
    type: "session.send", sessionId: projects[target].session, prompt, images,
  }]);
  else assertQueueCommand(commands, projects[0].session, prompt, images);
  assert.deepEqual(queue(), initialQueue);
  for (const { session } of projects.slice(0, 2)) {
    assert.equal(server.store.getAgentSession(session).policy, "plan_readonly");
    assert.equal(server.sessions.listMessages(session).length, 0);
  }
}

async function checkPartialSnapshot(fixtures) {
  console.log("Checking temporarily unavailable and conflicting session ownership");
  const { open, close, projects, project, server, composer, toggle, stored, settle, copies, png } = fixtures;
  const profile = "partial-snapshot";
  const files = pair("unavailable", png);
  let page = await open("", profile);
  await toggle(optIn);
  await composer().fill(original);
  await project(1);
  await composer().fill("第二工作区");
  await add(page, files);
  await project(0);
  await settle();
  const saved = await copies();
  await close();
  const getSnapshot = server.store.getSnapshot;
  let moved = false;
  server.store.getSnapshot = function () {
    const snapshot = getSnapshot.call(this);
    const unavailable = snapshot.agentSessions.find(s => s.id === projects[1].session);
    if (moved) {
      const other = snapshot.agentSessions.find(s => s.id === projects[0].session);
      unavailable.worktreeId = other.worktreeId;
      unavailable.projectId = other.projectId;
    } else {
      snapshot.worktrees = snapshot.worktrees.filter(w => w.id !== unavailable.worktreeId);
      snapshot.agentSessions = snapshot.agentSessions.filter(s => s !== unavailable);
    }
    return snapshot;
  };
  page = await open("", profile);
  await page.getByText(/已单独隔离/).waitFor();
  assert.equal(await composer().inputValue(), original);
  await composer().fill("可编辑的工作区");
  await settle();
  assert.deepEqual(JSON.parse((await stored())[1]), {
    [projects[0].session]: "可编辑的工作区", [projects[1].session]: "第二工作区",
  });
  assert.deepEqual(await copies(), saved);
  await close();
  moved = true;
  page = await open("once", profile);
  await page.getByRole("tab", { name: "Second", exact: true }).click();
  await composer().fill("重试期间的新输入");
  await add(page, pair("temporary", png));
  await fixtures.button("重试读取").click();
  const checkInput = async () => {
    const input = page.getByRole("textbox", { name: "恢复期间的输入", exact: true });
    await input.waitFor();
    await page.locator(".attachment img").waitFor();
    assert.equal(await input.inputValue(), "重试期间的新输入");
    assert.deepEqual(await page.locator(".attachment .attachment-card-name").allTextContents(), ["temporary.txt", "temporary.png"]);
    assert.equal(await fixtures.button("发送").count(), 0);
    assert.equal(await fixtures.button("加入待发队列").count(), 0);
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true, value: { writeText: async text => { window.copiedInput = text; } },
      });
    });
    await fixtures.button("复制正文").click();
    assert.equal(await page.evaluate(() => window.copiedInput), "重试期间的新输入");
    await input.press("Control+Enter");
    await input.fill("重试期间的新输入");
    assert.deepEqual(await page.evaluate(() => window.commands), []);
    await settle();
  };
  await checkInput();
  await page.getByRole("tab", { name: "First", exact: true }).click();
  await close();
  page = await open("", profile);
  await page.getByRole("tab", { name: "恢复期间的输入", exact: true }).click();
  await checkInput();
  await page.getByRole("tab", { name: "Second", exact: true }).click();
  await page.getByText(/此聊天的草稿归属待核对/).waitFor();
  assert.equal(await composer().count(), 0);
  assert.equal(await page.locator(".attachment").count(), 0);
  assert.deepEqual(await page.evaluate(() => window.commands), []);
  await page.getByRole("tab", { name: "First", exact: true }).click();
  assert.equal(await composer().inputValue(), "可编辑的工作区");
  server.store.getSnapshot = getSnapshot;
  server.store.appendEvent("test.snapshot", "restored", {});
  await page.getByText(/已单独隔离/).waitFor({ state: "hidden" });
  await project(1);
  await page.locator(".attachment img").waitFor();
  assert.equal(await composer().inputValue(), "第二工作区");
  assert.deepEqual((await copies()).filter(f => f.name.startsWith("unavailable")), saved);
  assert.equal((await copies()).length, 4);
  await verifyRequest(page, fixtures, "第二工作区", files, 1);
  await close();
}

function abortCopy(target) {
  const put = IDBObjectStore.prototype.put;
  window.refused = target;
  window.puts = [];
  IDBObjectStore.prototype.put = function (file, key) {
    const request = put.call(this, file, key);
    if (this.transaction.db.name !== "flow.prompt-attachments.v1") return request;
    window.puts.push(file.name);
    if (file.name === window.refused) request.addEventListener("success", () => this.transaction.abort());
    return request;
  };
}

export async function checkDraftRetries(fixtures) {
  const { open, cancel, close, png, button, toggle, composer, project, stored, copies, canLeave, settle } = fixtures;
  const before = pair("old", png);
  const fresh = pair("same", readFileSync("apps/desktop/src/assets/agents/kiro.png"));
  for (const mode of ["overflow", "other", "retry", "prepare", "body", "publish", "commit", "remove", "replace", "revoke"]) {
    console.log("Checking interrupted attachment append", mode);
    const profile = "aborted-" + mode;
    let page = await open("", profile);
    await toggle(optIn);
    await composer().fill(original);
    await add(page, before);
    await settle();
    const target = mode === "retry" ? fresh[0] : fresh[1];
    await page.evaluate(abortCopy, target.name);
    await add(page, fresh);
    const repair = button("补回附件 " + target.name);
    await repair.waitFor();
    assert.equal(Object.values(JSON.parse((await stored())[2])).flat().length, 4);
    assert.equal((await copies()).length, 3);
    assert.equal(await page.evaluate(canLeave), false);
    const release = () => page.evaluate(() => { window.refused = ""; window.puts = []; });
    if (mode !== "other") await release();
    let body = original, expected = [...before, ...fresh], puts = [target.name];
    if (["prepare", "body", "publish"].includes(mode)) {
      await page.evaluate(fault => window.setFault(fault), mode);
      await composer().fill("短正文写入失败");
      await page.getByText(/未能保存设置|草稿保存失败/).first().waitFor();
      assert.equal(await page.evaluate(canLeave), false);
      assert.equal(await repair.count(), mode === "publish" ? 0 : 1);
      await page.evaluate(() => window.setFault(""));
      if (mode === "body") { await button("重试保存").click(); await settle(); }
      await composer().fill(body = "恢复短正文");
    } else if (mode === "commit") {
      await page.evaluate(holdDraftWrite, "commit");
      await button("重试保存").click();
      await page.waitForFunction(() => !!window.releaseDraft);
      await composer().fill(body = "补写完成期间的编辑");
      await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
      assert.equal(await page.evaluate(canLeave), false);
      await page.evaluate(() => window.releaseDraft());
    } else if (mode === "remove" || mode === "revoke") {
      await page.evaluate(holdDraftWrite, "open");
      await button("重试保存").click();
      await page.waitForFunction(() => !!window.releaseDraft);
      if (mode === "remove") {
        await page.getByTitle("移除附件 " + target.name).click();
        expected.pop();
      } else {
        await toggle(optIn);
        expected = [];
      }
      await page.evaluate(() => window.releaseDraft());
      puts = [];
    } else if (mode === "replace") {
      const replacement = pair("same", png)[1];
      await page.getByLabel("重新选择 " + target.name).setInputFiles(replacement);
      expected[3] = replacement;
    } else {
      if (mode === "other") await project(1);
      await composer().fill(large, { timeout: 60000 });
      await over(page);
      if (mode === "other") { await project(0); await release(); }
      assert(await repair.isVisible());
      assert.equal(await page.evaluate(canLeave), false);
      if (mode === "retry") {
        await button("重试保存").click();
        await repair.waitFor({ state: "hidden" });
        assert.equal((await copies()).length, 4);
        assert.equal(await page.evaluate(canLeave), false);
      }
      if (mode === "other") {
        await project(1);
        await composer().fill("第二工作区", { timeout: 60000 });
        await project(0);
      } else {
        if (mode === "overflow") await cancel(large);
        await composer().fill(original, { timeout: 60000 });
      }
    }
    await settle();
    assert.deepEqual(await page.evaluate(() => window.puts), puts);
    assert.equal((await copies()).length, expected.length);
    assert.equal(await repair.count(), 0);
    await close();
    page = await open("", profile);
    await settle();
    assert.equal((await copies()).length, expected.length);
    assert.deepEqual(await page.locator(".attachment .attachment-card-name").allTextContents(), expected.map(f => f.name));
    await verifyRequest(page, fixtures, body, expected);
    await close();
  }
}

async function checkDeletedChats(fixtures) {
  console.log("Checking session, room and Bot deletion while another worktree is over capacity");
  const { open, close, projects, project, server, composer, toggle, stored, settle, copies, png } = fixtures;
  const profile = "deleted-chats";
  const files = pair("kept", png);
  const worktreeId = projects[0].id;
  const { projectId } = server.store.getAgentSession(projects[0].session);
  const { session } = await server.executeCommand({
    type: "session.create", worktreeId, title: "Disposable", providerId: "mock", policy: "plan_readonly",
  });
  const { bot } = await server.executeCommand({
    type: "bot.save", name: "临时助手", role: "custom", providerId: "mock", policy: "plan_readonly",
    systemPrompt: "离线草稿检查", memoryRules: [],
  });
  const { room } = await server.executeCommand({
    type: "team.room.create", projectId, worktreeId, name: "临时群聊", topic: "离线草稿检查",
    moderatorBotId: "bot-coordinator", memberBotIds: ["bot-architect", "bot-reviewer"],
    maxRounds: 2, deliverableKind: "plan",
  });
  let page = await open("", profile);
  await toggle(optIn);
  await project(0);
  await page.getByRole("tab", { name: "First", exact: true }).click();
  await composer().fill(original);
  await add(page, files);
  await settle();
  await page.getByRole("tab", { name: "Disposable", exact: true }).click();
  await composer().fill("临时会话");
  await add(page, pair("disposable", png));
  await settle();
  await page.locator(".bot-main").filter({ hasText: bot.name }).click();
  await composer().fill("临时 Bot");
  await add(page, pair("bot", png));
  await settle();
  await page.locator(".bot-main").filter({ hasText: room.name }).click();
  await page.getByLabel("群聊输入框").fill("临时群聊文字");
  await settle();
  await project(1);
  await composer().fill("第二工作区");
  await settle();
  assert.equal(Object.keys(JSON.parse((await stored())[1])).length, 5);
  assert.equal((await copies()).length, 6);
  await composer().fill(large, { timeout: 60000 });
  await over(page);
  await server.executeCommand({ type: "session.delete", sessionId: session.id });
  await server.executeCommand({ type: "team.room.delete", roomId: room.id });
  await server.executeCommand({ type: "bot.delete", botId: bot.id });
  await page.waitForFunction(() => {
    const marker = JSON.parse(localStorage.getItem("flow.draft-checkpoint.v1"));
    return !marker.interrupted && Object.keys(marker.snapshot.owners).length === 2;
  });
  await project(0);
  assert.equal(await composer().inputValue(), original);
  await close();
  page = await open("", profile);
  await settle();
  assert.deepEqual(JSON.parse((await stored())[1]), {
    [projects[0].session]: original, [projects[1].session]: "第二工作区",
  });
  assert.equal((await copies()).length, 2);
  const marker = await page.evaluate(() => localStorage.getItem("flow.draft-checkpoint.v1"));
  for (const id of [room.id, bot.id, session.id]) assert(!marker.includes(id));
  await verifyRequest(page, fixtures, original, files);
  await close();
}

export async function checkDraftOwners(fixtures) {
  await checkPartialSnapshot(fixtures);
  await checkDeletedChats(fixtures);
  const { open, cancel, close, png, button, project, projects, toggle, composer, server, root, settle, stored, copies } = fixtures;
  const third = join(root, "Third");
  mkdirSync(third);
  const path = join(third, "fixture.txt");
  writeFileSync(path, "保留磁盘文件");
  const importThird = async () => {
    const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath: third });
    const { session } = await server.executeCommand({ type: "session.create", worktreeId: mainWorktree.id,
      providerId: "mock", policy: "plan_readonly", title: "Third" });
    projects[2] = { id: mainWorktree.id, session: session.id };
    return projects[2];
  };
  for (const mode of ["text", "prepare", "retain", "revoke", "legacy"]) {
    console.log("Checking removed project", mode);
    const profile = "removed-" + mode;
    const files = mode === "text" || mode === "prepare" ? [] : pair("old", png);
    const removed = await importThird();
    let page = await open("", profile);
    if (files.length) await toggle(optIn);
    for (const i of [0, 1, 2]) {
      await project(i);
      await composer().fill([original, "第二工作区", "已移除的正文"][i]);
      if (files.length && i !== 1) await add(page, i ? pair("removed", png) : files);
      await settle();
    }
    const refuse = mode === "prepare" || mode === "legacy";
    if (!refuse) {
      await project(1);
      await composer().fill(large, { timeout: 60000 });
      await over(page);
    }
    await project(0);
    if (refuse) await page.evaluate(() => window.setFault("prepare"));
    const title = page.locator(".project-title").filter({ hasText: "Third" });
    await title.click({ button: "right" });
    await page.getByRole("menuitem", { name: "从 Flow 移除" }).click();
    await button("移除项目").click();
    await title.waitFor({ state: "hidden" });
    assert.equal(readFileSync(path, "utf8"), "保留磁盘文件");
    assert(!server.store.getSnapshot().worktrees.some(w => w.id === removed.id));
    if (mode === "revoke") {
      await button("Flow 设置").click();
      await button("聊天与输入").click();
      await page.getByRole("switch", { name: optIn }).click();
      await button("关闭设置").click();
    }
    await button("重试保存").click();
    await cancel(original);
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    assert.equal((await stored())[1].includes(removed.session), refuse);
    await close(mode === "legacy");

    const getSnapshot = server.store.getSnapshot;
    if (mode === "legacy") {
      // A previous server version recorded only projectId. A matching path
      // or project name after a fresh import is not proof of ownership.
      assert.notEqual((await importThird()).id, removed.id);
      server.store.getSnapshot = function () {
        const snapshot = getSnapshot.call(this);
        for (const event of snapshot.recentEvents) if (event.type === "project.removed") delete event.payload.worktreeIds;
        return snapshot;
      };
      page = await open("once", profile);
      await button("重试读取").click();
      await page.getByText(/已单独隔离/).waitFor();
      await project(2);
      assert.equal(await composer().inputValue(), "");
      assert.deepEqual(await page.locator(".attachment .attachment-card-name").allTextContents(), []);
      await composer().fill("同名新项目");
      await settle();
      const held = JSON.parse((await stored())[1]);
      assert.equal(held[removed.session], "已移除的正文");
      assert.equal(held[projects[2].session], "同名新项目");
      assert.equal((await copies()).length, 4);
      await project(0);
      await close();
      server.store.getSnapshot = getSnapshot;
    }
    page = await open("", profile);
    await settle();
    const expected = mode === "revoke" ? [] : files;
    assert.equal(await composer().inputValue(), original);
    await project(1);
    assert.equal(await composer().inputValue(), "第二工作区");
    if (mode === "legacy") {
      await project(2);
      assert.equal(await composer().inputValue(), "同名新项目");
    }
    await project(0);
    await button("Flow 设置").click();
    await button("聊天与输入").click();
    assert.equal(await page.getByRole("switch", { name: optIn }).isChecked(), expected.length > 0);
    await button("关闭设置").click();
    const checkpoint = await page.evaluate(() => localStorage.getItem("flow.draft-checkpoint.v1"));
    for (const id of [removed.id, removed.session]) {
      assert(!checkpoint.includes(id));
      assert(!(await stored()).some(raw => raw?.includes(id)));
    }
    if (files.length) assert.equal((await copies()).length, expected.length);
    else assert(!await page.evaluate(async () => (await indexedDB.databases()).some(db => db.name === "flow.prompt-attachments.v1")));
    await verifyRequest(page, fixtures, original, expected);
    if (mode === "text") {
      await button("新标签页").click();
      await page.getByText("新建聊天", { exact: true }).click();
      await button("模型和推理强度").click();
      await button("Mock").click();
      await page.keyboard.press("Escape");
      await composer().fill("/plan");
      await page.getByRole("option").filter({ hasText: "/plan" }).waitFor();
      await composer().press("Enter");
      await button("权限 · 只读规划").waitFor();
      await composer().fill("新聊天");
      await button("发送").click();
      await page.waitForFunction(() => window.commands.length === 2);
      const created = await page.evaluate(() => window.creation);
      assert.equal(created.worktreeId, projects[0].id);
      assert.equal(created.providerId, "mock");
      assert.equal(created.policy, "plan_readonly");
      assert(!created.confirmFullAccess);
      assert.deepEqual(await page.evaluate(() => window.commands[1]), {
        type: "session.send", sessionId: "offline-session", prompt: "新聊天", images: [],
      });
    }
    await close();
  }
}
