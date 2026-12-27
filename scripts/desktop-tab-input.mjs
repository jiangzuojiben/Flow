import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

async function until(test, message) {
  const end = Date.now() + 8500;
  while (!await test()) {
    if (Date.now() > end) throw Error(message);
    await pause(25);
  }
}

async function startTerminal(server, worktreeId, project, root) {
  const stdin = join(root, "stdin.bin");
  const writes = [];
  const received = () => existsSync(stdin) ? readFileSync(stdin, "latin1") : "";
  const hex = value => Buffer.from(value, "latin1").toString("hex");
  const term = server.ptys.createSession({
    worktreeId, cwd: project, title: "T",
    executable: { file: process.execPath, args: [resolve("scripts/fixtures/tab-input.mjs"), stdin] },
  });
  const write = server.ptys.write.bind(server.ptys);
  server.ptys.write = (id, data) => {
    assert.equal(id, term.id);
    writes.push(data);
    write(id, data);
  };
  const echo = () => server.ptys.getScrollback(term.id);
  await until(() => echo().includes("READY-" + term.pid), "Raw PTY did not start");
  const raw = () => ({ pid: term.pid, writes: writes.map(hex), stdin: hex(received()), echo: echo() });

  // Only strip complete replies to recorded terminal requests that also
  // appeared in the mouse-only control, separately on each side of ConPTY.
  function calibrate(keys) {
    const replies = [];
    if (echo().includes("\x1b[c")) replies.push("\x1b[?1;2c");
    if (echo().includes("\x1b[?1004h")) replies.push("\x1b[I", "\x1b[O");
    const observed = raw => replies.filter(seq => raw.includes(seq));
    const socketProtocol = observed(writes.join(""));
    const stdinProtocol = observed(received());
    const strip = (raw, protocols) => protocols.reduce((s, seq) => s.replaceAll(seq, ""), raw);
    const expectKeys = expected => {
      assert.equal(strip(writes.join(""), socketProtocol), expected, "Unexpected PTY write");
      assert.equal(strip(received(), stdinProtocol), expected, "Unexpected process stdin");
      const active = server.ptys.listSessions().find(t => t.id === term.id);
      assert.equal(active?.status, "running");
      assert.equal(active?.pid, term.pid);
    };
    expectKeys("");
    // A new input byte gives us a processing barrier on both sides of the PTY.
    const marker = async (key, expected) => {
      await keys.press(key);
      await until(() => strip(received(), stdinProtocol).endsWith(key), "Input marker did not reach the child");
      expectKeys(expected);
      await until(() => echo().includes("ACK-" + hex(key)), "Child failed to echo its input marker");
    };
    return marker;
  }
  return { raw, calibrate };
}

async function openWebPreview(app, page, webPort) {
  await page.keyboard.press("Control+Shift+b");
  await page.getByRole("textbox", { name: "网址" }).fill("http://127.0.0.1:" + webPort);
  await page.keyboard.press("Enter");
  await page.getByRole("tab", { name: "Web", exact: true }).waitFor();
  const guestId = await page.locator("webview").evaluate(node => node.getWebContentsId());
  await app.evaluate(({ webContents }, id) => {
    globalThis.guestTabs = [];
    webContents.fromId(id).on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.code === "Tab") {
        globalThis.guestTabs.push([input.control, input.isAutoRepeat, event.defaultPrevented]);
      }
    });
  }, guestId);
  const guest = script => app.evaluate(({ webContents }, { guestId, script }) =>
    webContents.fromId(guestId).executeJavaScript(script), { guestId, script });
  const send = (id, keyCode, type = "keyDown", modifiers = []) => app.evaluate(({ webContents, BrowserWindow }, input) => {
    const target = input.id ? webContents.fromId(input.id) : BrowserWindow.getAllWindows()[0].webContents;
    target.sendInputEvent(input.key);
  }, { id, key: { keyCode, type, modifiers } });
  const web = () => guest("[document.activeElement.id, first.value, first.selectionStart, first.selectionEnd]");
  await guest('first.focus(); first.value = "unsubmitted WEB"; first.setSelectionRange(3, 8)');
  const webState = ["first", "unsubmitted WEB", 3, 8];
  assert.deepEqual(await web(), webState);
  return { guestId, send, web, webState };
}

async function exerciseTabs(app, page, terminal, webPort, file, original) {
  const keys = page.keyboard;
  const tab = name => page.getByRole("tab", { name, exact: true });
  const list = page.getByRole("listbox", { name: "最近访问的标签页" });
  const preview = name => list.getByRole("option", { name, exact: true, selected: true }).waitFor();
  const focus = async name => {
    await page.getByRole("tab", { name, exact: true, selected: true }).waitFor();
    await list.waitFor({ state: "hidden" });
    const css = { A: ".composer textarea", T: ".xterm-helper-textarea", "probe.txt": ".cm-content" }[name];
    if (css) await page.waitForFunction(selector => document.activeElement.matches(selector), css);
  };
  const click = async name => { await tab(name).click(); await focus(name); };
  await tab("A").waitFor();
  // Record events before the application registers its window capture handlers.
  await page.addInitScript(() => {
    window.tabEvents = [];
    window.addEventListener("keydown", e => {
      if (e.code === "Tab") window.tabEvents.push([e.ctrlKey, e.shiftKey, e.repeat, e.isTrusted, e.target.className]);
    }, true);
    window.addEventListener("keyup", e => {
      if (e.code === "Tab" && window.loseTabUp) {
        window.loseTabUp = false;
        e.stopImmediatePropagation();
      }
    }, true);
  });
  await page.reload();
  await focus("A");
  // Repaint the hidden test window before sending trusted keyboard input.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1200, 760));
  await page.waitForFunction(() => Math.abs(innerWidth - 1200) < 2);
  const composer = page.getByRole("textbox", { name: "聊天输入框" });
  const body = "Offline draft 中文";
  const selectText = () => composer.evaluate(n => n.setSelectionRange(2, 8));
  const chat = () => composer.evaluate(n => [n.value, n.selectionStart, n.selectionEnd]);
  await composer.fill(body);
  await keys.press("Control+p");
  await page.getByLabel("搜索内容", { exact: true }).fill("probe.txt");
  await page.getByRole("option").filter({ hasText: "probe.txt" }).first().click();
  await focus("probe.txt");
  await keys.press("Control+End");
  await keys.insertText("unsaved-KEEP");
  for (let i = 0; i < 4; i++) await keys.press("Shift+ArrowLeft");
  const editor = () => page.locator(".cm-content").evaluate(node => [
    [...node.querySelectorAll(".cm-line")].map(line => line.textContent).join("\n"), getSelection().toString(),
  ]);
  const unchanged = [original + "unsaved-KEEP", "KEEP"];
  assert.deepEqual(await editor(), unchanged);
  const { guestId, send, web, webState } = await openWebPreview(app, page, webPort);

  // Let xterm attach and report focus without any keyboard input.
  await click("T");
  await pause(250);
  await click("A");
  await selectText();
  await click("T");
  await pause(250);
  await click("A");
  const byMouse = await chat();
  const marker = terminal.calibrate(keys);
  const repeat = async () => {
    for (let i = 0; i < 3; i++) await keys.down("Tab");
    await keys.up("Tab");
  };
  const start = async () => { await keys.down("Control"); await keys.down("Tab"); };

  await selectText();
  await start();
  await preview("T");
  assert.deepEqual(await list.getByRole("option").evaluateAll(rows => rows.map(n => n.getAttribute("aria-label"))),
    ["A", "T", "Web", "probe.txt"]);
  await keys.up("Control");
  await keys.up("Tab");
  await focus("T");
  await marker("p", "p");
  await keys.press("Control+Tab");
  await focus("A");
  assert.deepEqual(await chat(), byMouse);
  assert.equal(byMouse[0], body);

  // Release Ctrl, wait for real xterm autofocus, then repeat the same Tab
  // with no intervening Tab up. A subsequent independent Tab must still work.
  await start();
  await preview("T");
  await keys.up("Control");
  await focus("T");
  await repeat();
  assert.deepEqual(await page.evaluate(() => window.tabEvents.slice(-3)),
    Array(3).fill([false, false, true, true, "xterm-helper-textarea"]));
  await marker("q", "pq");
  await keys.down("Tab");
  await keys.down("Tab");
  await keys.up("Tab");
  await marker("r", "pq\t\tr");

  await keys.press("Control+Tab");
  await focus("A");
  await selectText();
  await start();
  await preview("T");
  await keys.press("Escape");
  await keys.down("Tab");
  await list.waitFor({ state: "hidden" });
  await keys.up("Control");
  await repeat();
  await focus("A");
  assert.deepEqual(await chat(), [body, 2, 8]);
  await keys.press("Control+Tab");
  await focus("T");

  // Lose Tab up in another window after blur. Even a lost release must not
  // swallow repeats of the next independent press.
  await start();
  await preview("A");
  await page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    window.loseTabUp = true;
  });
  await keys.up("Control");
  await repeat();
  await focus("T");
  assert.equal(await page.evaluate(() => window.loseTabUp), false);
  await keys.down("Tab");
  await keys.down("Tab");
  await keys.up("Tab");
  await marker("s", "pq\t\tr\t\ts");

  await keys.down("Control");
  await keys.down("Shift");
  await keys.down("Tab");
  await preview("probe.txt");
  await keys.up("Control");
  await focus("probe.txt");
  await repeat();
  await keys.up("Shift");
  assert.deepEqual(await editor(), unchanged);
  await keys.press("Tab");
  assert.match((await editor())[0], /\n[ \t]+unsaved-KEEP$/);
  await keys.press("Control+z");
  assert.deepEqual(await editor(), unchanged);

  // Repeats while Ctrl is still down continue to cycle, including in reverse.
  await keys.down("Control");
  await keys.down("Shift");
  for (const label of ["Web", "A", "T"]) {
    await keys.down("Tab");
    await preview(label);
  }
  await keys.up("Control");
  await focus("T");
  await repeat();
  await keys.up("Shift");
  await marker("t", "pq\t\tr\t\tst");

  // Cross the renderer/guest boundary in each direction during a single press.
  await keys.down("Control");
  await keys.down("Shift");
  await keys.down("Tab");
  await preview("Web");
  await keys.up("Shift");
  await keys.up("Control");
  await focus("Web");
  await send(guestId, "Tab", "keyDown", ["isAutoRepeat"]);
  await send(guestId, "Tab", "keyUp");
  await keys.up("Tab");
  assert.deepEqual(await app.evaluate(() => globalThis.guestTabs.at(-1)), [false, true, true]);
  assert.deepEqual(await web(), webState);
  await send(guestId, "Control", "keyDown", ["control"]);
  await send(guestId, "Tab", "keyDown", ["control"]);
  await preview("T");
  await send(guestId, "Tab", "keyDown", ["control", "isAutoRepeat"]);
  await preview("probe.txt");
  await send(guestId, "Tab", "keyUp", ["control"]);
  await send(guestId, "Tab", "keyDown", ["control", "shift"]);
  await preview("T");
  await send(guestId, "Escape", "keyDown", ["control"]);
  await send(guestId, "Escape", "keyUp", ["control"]);
  await send(guestId, "Control", "keyUp");
  await focus("Web");
  await send(guestId, "Tab", "keyDown", ["isAutoRepeat"]);
  await send(guestId, "Tab", "keyUp");
  assert.deepEqual(await app.evaluate(() => globalThis.guestTabs.at(-1)), [false, true, true]);
  assert.deepEqual(await web(), webState);
  await send(guestId, "Control", "keyDown", ["control"]);
  await send(guestId, "Tab", "keyDown", ["control"]);
  await preview("T");
  await send(guestId, "Control", "keyUp");
  await focus("T");
  await page.evaluate(() => { window.tabEvents.length = 0; });
  await send(null, "Tab", "keyDown", ["isAutoRepeat"]);
  await send(null, "Tab", "keyUp");
  await marker("u", "pq\t\tr\t\tstu");
  assert.deepEqual(await page.evaluate(() => window.tabEvents), [[false, false, true, true, "xterm-helper-textarea"]]);
  await keys.press("Control+Tab");
  await focus("Web");
  assert.deepEqual(await web(), webState);
  await send(guestId, "Tab");
  await until(async () => (await web())[0] === "next", "Fresh Tab did not move web focus");
  await send(guestId, "Tab", "keyDown", ["isAutoRepeat"]);
  await send(guestId, "Tab", "keyUp");
  await until(async () => (await web())[0] === "last", "Independent Tab repeat did not move web focus");
  assert.deepEqual(await app.evaluate(() => globalThis.guestTabs.at(-1)), [false, true, false]);
  await click("probe.txt");
  assert.deepEqual(await editor(), unchanged);
  await tab("probe.txt").locator(".modified").waitFor();
  assert.equal(readFileSync(file, "utf8"), original);
  await click("A");
  assert.equal(await composer.inputValue(), body);
}

export async function checkMixedTabInput() {
  console.log("Checking held Tab across chat, editor, webview and raw PTY");
  const root = mkdtempSync(join(tmpdir(), "flow-tab-input-"));
  const project = join(root, "Flow");
  mkdirSync(project);
  const original = "first line\nsecond line\n";
  const file = join(project, "probe.txt");
  writeFileSync(file, original);
  const fixture = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end('<!doctype html><title>Web</title><input id="first"><input id="next"><input id="last">');
  });
  const reservation = createServer();
  let app, server, terminal;
  const errors = [];
  try {
    const webPort = await bindTestPort(fixture);
    const port = await bindTestPort(reservation, webPort);
    await new Promise(done => reservation.close(done));
    server = await createFlowServer({ port, dataDir: join(root, "runtime") });
    const create = server.sessions.createSession.bind(server.sessions);
    server.sessions.createSession = request => {
      assert.equal(request.providerId, "mock");
      assert.equal(request.policy, "plan_readonly");
      return create(request);
    };
    const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath: project });
    const worktreeId = mainWorktree.id;
    await server.executeCommand({ type: "session.create", worktreeId, providerId: "mock", title: "A", policy: "plan_readonly" });
    terminal = await startTerminal(server, worktreeId, project, root);
    const env = { ...process.env, FLOW_SERVER_URL: "http://127.0.0.1:" + port, FLOW_E2E: "1" };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.FLOW_RENDERER_URL;
    delete env.FLOW_SMOKE_TEST;
    app = await electron.launch({
      executablePath: electronPath, env,
      args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile")],
    });
    const page = await app.firstWindow();
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(8500);
    await exerciseTabs(app, page, terminal, webPort, file, original);
    assert.deepEqual(errors, []);
    console.log("Mixed tab input checks passed");
  } finally {
    if (terminal) console.log("Isolated PTY bytes", JSON.stringify(terminal.raw()));
    await app?.close().catch(() => {});
    fixture.closeAllConnections();
    await new Promise(done => fixture.close(done));
    await server?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
}
