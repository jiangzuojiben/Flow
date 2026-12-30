import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { bindTestPort } from "../test-port.mjs";

// Keep a handle to the original control. A fresh locator, focus() or fill()
// after dismissal could mask either a remount or a lost insertion point.
function observe(field, [start, end]) {
  field.setSelectionRange(start, end, start === end ? "forward" : "backward");
  const original = field.value;
  const typed = original.slice(0, start) + "q" + original.slice(end);
  const events = [];
  const controller = new AbortController();
  const target = el => {
    if (el === field) return "source";
    if (el.closest("dialog")?.ariaLabel !== "前往通知？") return el.tagName;
    return el.tagName === "DIALOG" ? "backdrop" : "guard";
  };
  for (const type of ["focusin", "focusout", "pointerdown", "mousedown", "pointerup", "mouseup", "click",
    "keydown", "beforeinput", "input", "keyup", "submit"]) {
    document.addEventListener(type, e => {
      events.push([type, target(e.target), e.isTrusted, target(document.activeElement)]);
    }, { capture: true, signal: controller.signal });
  }
  const state = after => ({
    connected: field.isConnected, focused: field === document.activeElement, window: document.hasFocus(),
    range: [field.selectionStart, field.selectionEnd, field.selectionDirection],
    size: field.value.length, valid: field.value === (after ? typed : original),
    depth: document.querySelectorAll(":modal").length,
  });
  return { state, events, stop: () => controller.abort() };
}

function checkTrace(events, action) {
  const keys = action === "escape" || action === "held";
  const surface = action === "continue" || action === "close" ? "guard" : "backdrop";
  const gesture = keys ? ["keydown:guard"] : [
    "pointerdown:" + surface, "mousedown:" + surface,
    ...(action === "close" ? ["focusout:guard", "focusin:guard"] : []),
    "pointerup:" + surface, "mouseup:" + surface, "click:" + surface,
  ];
  // showModal focuses the first button before the explicit autofocus moves
  // to Continue. No part of the pointer gesture may reach the source.
  assert.deepEqual(events.map(([type, node]) => type + ":" + node), [
    "focusout:source", "focusin:guard", "focusout:guard", "focusin:guard",
    ...gesture, "focusout:guard", "focusin:source", ...(keys ? ["keyup:source"] : []),
    "keydown:source", "beforeinput:source", "input:source", "keyup:source",
  ]);
  for (const [type, node, trusted, active] of events) {
    assert.ok(trusted);
    if (type !== "focusout") assert.equal(active, node === "backdrop" ? "guard" : node);
  }
}

const center = locator => locator.evaluate(el => {
  const b = el.getBoundingClientRect();
  return [b.left + b.width / 2, b.top + b.height / 2];
});
const backdrop = (dialog, point) => dialog.evaluate((el, point) => {
  const b = el.getBoundingClientRect();
  const [x, y] = point || [b.left - 55, b.top + b.height / 2];
  if (document.elementFromPoint(x, y) !== el || !el.matches(":modal") ||
    (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom)) throw new Error("Not on the modal backdrop");
  return [x, y];
}, point);

export async function checkNoticeCancellation({ page, server, session, other, alert, completed, setRequests, selected, offline, reconnect }) {
  const button = name => page.getByRole("button", { name, exact: true });
  const dialog = name => page.getByRole("dialog", { name, exact: true });
  const guard = dialog("前往通知？");
  const bot = dialog("新建 Bot");
  const queue = dialog("编辑待发消息");
  const db = server.store.db;
  const stored = () => ({
    bots: db.prepare("SELECT count(*) AS n FROM role_bots").get().n,
    queued: db.prepare("SELECT id, content, position, paused FROM queued_prompts WHERE session_id = ?").all(session.id),
    policy: db.prepare("SELECT policy, status FROM agent_sessions WHERE id IN (?, ?) ORDER BY id").all(session.id, other.id),
  });
  const baseline = stored();
  assert.equal(baseline.queued[0].paused, 1);
  const marker = randomUUID().slice(-12);
  let leaked = false;
  const writes = [];
  const monitor = req => {
    if (req.url().includes(marker) || req.postData()?.includes(marker)) leaked = true;
    if (req.method() !== "POST" || !req.url().endsWith("/api/command")) return;
    const { type, operation } = req.postDataJSON();
    if (type === "session.queue" && operation.action === "edit") return;
    if (/^(bot\.save|agents\.(answer|respond|update)|session\.(queue|send|abort|update)|gate\.resolve)$/.test(type)) writes.push(type);
  };
  page.on("request", monitor);
  const approval = () => alert("智能体需要审批", () => setRequests([{
    id: randomUUID(), sessionId: other.id, title: "取消后定位检查",
    options: [{ optionId: "allow", kind: "allow_once", name: "允许一次" }],
  }]));
  const unchanged = () => {
    assert.deepEqual(writes, []);
    assert.deepEqual(stored(), baseline);
  };
  const exercise = async (name, field, value, range, action, underlying) => {
    await field.fill(value);
    const trace = await field.evaluateHandle(observe, range);
    const before = await trace.evaluate(t => t.state(false));
    assert.ok(before.connected && before.focused && before.window && before.valid);
    assert.deepEqual(before.range, [...range, range[0] === range[1] ? "forward" : "backward"]);
    const point = underlying && await center(underlying);
    const open = action === "revoked" ? await approval() : await completed(other);
    await open();
    await guard.waitFor();
    assert.equal(await page.locator(":modal").count(), before.depth + 1);
    assert.ok(await button("继续编辑").evaluate(el => el === document.activeElement));
    if (action === "escape") await page.keyboard.press("Escape");
    else if (action === "continue") await button("继续编辑").click();
    else if (action === "close") await guard.getByRole("button", { name: "关闭", exact: true }).click();
    else if (action === "held") {
      await page.keyboard.down("Escape");
      await guard.waitFor({ state: "hidden" });
      const count = await page.evaluate(() => {
        window.dispatchEvent(new FocusEvent("blur"));
        window.dispatchEvent(new FocusEvent("focus"));
        return window.repeatKeys.length;
      });
      await page.keyboard.down("Escape");
      await page.keyboard.down("Escape");
      await page.keyboard.up("Escape");
      assert.deepEqual(await page.evaluate(n => window.repeatKeys.slice(n), count), ["Escape", "Escape"]);
    } else if (action === "revoked") {
      // State changes between press and release must not expose the source.
      await page.mouse.move(...await backdrop(guard));
      await page.mouse.down();
      try {
        await offline();
        await guard.filter({ hasText: "重新连接" }).waitFor();
        setRequests([]);
        await reconnect();
        await guard.filter({ hasText: "已处理" }).waitFor();
        assert.equal(await button("放弃修改并前往").count(), 0);
      } finally { await page.mouse.up(); }
    } else await page.mouse.click(...await backdrop(guard, point));
    await guard.waitFor({ state: "hidden" });
    // The original report also checked for focus loss after the click settled.
    if (name === "address-end") await pause(420);
    const after = await trace.evaluate(t => t.state(false));
    await page.keyboard.press("q");
    const { result, events } = await trace.evaluate(t => {
      t.stop();
      return { result: t.state(true), events: t.events };
    });
    await trace.dispose();
    assert.deepEqual(after, before, name + " " + action);
    const [start, end] = range;
    assert.deepEqual(result, { ...before, size: value.length - (end - start) + 1,
      range: [start + 1, start + 1, "forward"] }, name + " " + action);
    checkTrace(events, action);
    assert.equal(await selected(), session.worktreeId);
    unchanged();
  };

  let hits = 0;
  const endpoint = createServer((_, res) => { hits++; res.end(); });
  const port = await bindTestPort(endpoint);
  const inspect = message => { if (message.text().includes(marker)) leaked = true; };
  page.on("console", inspect);
  try {
    await page.keyboard.press("Control+Shift+b");
    const address = page.getByRole("textbox", { name: "网址" });
    const value = ("http://127.0.0.1:" + port + "/").padEnd(60, "x") + marker;
    for (const action of ["continue", "escape", "close", "backdrop"]) {
      await exercise("address-end", address, value, [72, 72], action);
    }
    await exercise("address-middle", address, value, [31, 31], "backdrop");
    await exercise("address-selection", address, value, [31, 43], "backdrop");
    await exercise("address-reconnect", address, value, [39, 39], "revoked");
    await exercise("address-held", address, value, [25, 30], "held");
    assert.equal(await page.locator("webview").count(), 0);
    assert.equal(hits, 0);
    assert.ok(!await page.evaluate(m => JSON.stringify([localStorage, sessionStorage]).includes(m), marker));
    assert.ok(!JSON.stringify(server.store.getSnapshot()).includes(marker));
    console.log("Address cancellation: trusted input, caret, selection, held Escape and revoked notice passed");
    await address.press("Escape");
    await page.getByRole("tab", { name: session.title, exact: true }).click();
    await button("编辑待发消息").click();
    const queued = queue.getByLabel("待发消息内容");
    await exercise("queue", queued, "queue-not-saved", [3, 6], "backdrop");
    await exercise("queue-save", queued, "queue-not-saved", [4, 4], "backdrop", button("保存"));
    await queue.getByRole("button", { name: "取消" }).click();
    // Other dialogs keep their original pointerdown dismissal and autofocus.
    await button("编辑待发消息").click();
    assert.ok(await queued.evaluate(el => el === document.activeElement));
    await page.mouse.move(...await backdrop(queue));
    await page.mouse.down();
    try { await queue.waitFor({ state: "hidden" }); }
    finally { await page.mouse.up(); }
    unchanged();
    await button("新建 Bot 或群聊").click();
    await page.getByRole("menuitem", { name: "新建 Bot" }).click();
    await bot.getByPlaceholder("它是谁，负责做什么").fill("offline-prompt");
    await bot.getByPlaceholder("每行一条，可选").fill("offline-rules");
    const name = bot.getByPlaceholder("为 Bot 取名");
    await exercise("bot", name, "bot-not-saved", [4, 7], "backdrop");
    await exercise("bot-submit", name, "bot-not-saved", [1, 1], "backdrop", button("创建 Bot"));
    // A drag that only starts or ends outside is not a backdrop click.
    // If a button had focus, cancellation must not pick an unrelated field.
    // Project visibility and sharing controls now precede the form footer.
    const cancel = bot.getByRole("button", { name: "取消" });
    await cancel.focus();
    assert.ok(await cancel.evaluate(el => el === document.activeElement));
    await (await completed(other))();
    const outside = await backdrop(guard);
    const inside = await center(button("放弃修改并前往"));
    for (const [from, to] of [[outside, inside], [inside, outside]]) {
      await page.mouse.move(...from);
      await page.mouse.down();
      await page.mouse.move(...to);
      await page.mouse.up();
      assert.ok(await guard.isVisible());
    }
    await page.mouse.click(...outside);
    await guard.waitFor({ state: "hidden" });
    assert.ok(await cancel.evaluate(el => el === document.activeElement));
    assert.equal(await bot.getByPlaceholder("它是谁，负责做什么").inputValue(), "offline-prompt");
    assert.equal(await bot.getByPlaceholder("每行一条，可选").inputValue(), "offline-rules");
    await (await approval())();
    await button("放弃修改并前往").click();
    await page.locator(".agent-approval:focus").filter({ hasText: "取消后定位检查" }).waitFor();
    await page.keyboard.press("Enter");
    await button("允许一次").click({ trial: true });
    assert.equal(await selected(), other.worktreeId);
    assert.equal(await page.locator(":modal").count(), 0);
    assert.equal(server.store.getSnapshot().agentApprovals.length, 1);
    unchanged();
    assert.equal(hits, 0);
    assert.equal(leaked, false);
    setRequests([]);
    await page.locator(".agent-approval").waitFor({ state: "hidden" });
    console.log("Nested queue and Bot backdrop, drag boundaries, original button and explicit jump passed");
  } finally {
    page.off("console", inspect);
    page.off("request", monitor);
    await new Promise(done => endpoint.close(done));
  }
}
