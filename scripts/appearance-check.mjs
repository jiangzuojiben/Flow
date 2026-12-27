import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { bindTestPort } from "./test-port.mjs";

// Run after npm run build. The profile, repository, chat and interactive
// process belong only to this check. Never change the host's native theme.
const dir = mkdtempSync(join(tmpdir(), "flow-appearance-"));
const output = resolve("output/playwright/appearance");
const project = join(dir, "Flow");
Object.assign(process.env, {
  HOME: dir, USERPROFILE: dir, APPDATA: join(dir, "roaming"), LOCALAPPDATA: join(dir, "local"),
  CODEX_HOME: join(dir, ".codex"), GROK_HOME: join(dir, ".grok"), GIT_CONFIG_GLOBAL: join(dir, ".gitconfig"),
});
mkdirSync(output, { recursive: true });
mkdirSync(project);
const git = (...args) => execFileSync("git", args, { cwd: project, windowsHide: true, stdio: "pipe" });
const errors = [];
let server, app, page;
const key = name => page.keyboard.press(name);
const button = name => page.getByRole("button", { name, exact: true });
const frame = () => page.evaluate(() => document.fonts.ready.then(() =>
  new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
const prefs = () => page.evaluate(() => JSON.parse(localStorage.getItem("flow.workbench.v1")).state.prefs);
const scroll = selector => page.locator(selector).evaluate(el => [el.scrollLeft, el.scrollTop]);
const style = (css, name = "fontFamily") => page.locator(css).first().evaluate((el, name) => getComputedStyle(el)[name], name);
const focused = selector => page.waitForFunction(css => document.activeElement?.matches(css), selector);

async function launch() {
  const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + server.port };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, env, timeout: 20000,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(dir, "profile"),
      "--disable-renderer-backgrounding", "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows", "--force-device-scale-factor=1"],
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  page.on("pageerror", err => errors.push(err.message));
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("flow:hostname");
    ipcMain.handle("flow:hostname", () => "Flow Test");
  });
  await page.locator(".status-bar[data-connected=true]").waitFor();
  if (await page.locator(".host-label").count() && await page.locator(".host-label").first().textContent() !== "Flow Test") {
    await page.reload();
    await page.locator(".status-bar[data-connected=true]").waitFor();
  }
  await resize(1460, 920);
}
async function resize(width, height) {
  await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), [width, height]);
  await page.waitForFunction(w => Math.abs(innerWidth - w) < 2, width);
}
async function capture(name) {
  await frame();
  assert.ok(await page.locator(".host-label").evaluateAll(nodes => nodes.every(n => n.textContent === "Flow Test")));
  const png = await app.evaluate(async ({ BrowserWindow }) =>
    (await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, { stayHidden: true, stayAwake: true }))
      .toPNG().toString("base64"));
  writeFileSync(join(output, name + ".png"), Buffer.from(png, "base64"));
}
async function openAppearance(rail = false) {
  if (rail) await button("Flow 设置").click();
  else await key("Control+,");
  await button("外观").click();
  await page.getByRole("radiogroup", { name: "主题" }).waitFor();
}
async function closeSettings() {
  await key("Escape");
  await page.locator(".settings-window").waitFor({ state: "detached" });
  await frame();
}
async function expectScheme(scheme) {
  await page.waitForFunction(value => document.documentElement.dataset.theme === value &&
    getComputedStyle(document.documentElement).colorScheme === value, scheme);
  await frame();
  const background = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBackgroundColor());
  assert.equal(background.toLowerCase(), scheme === "dark" ? "#2a2a2a" : "#eff1f4");
}
async function system(colorScheme, expected = colorScheme) {
  await page.emulateMedia({ colorScheme });
  await page.waitForFunction(dark => matchMedia("(prefers-color-scheme: dark)").matches === dark, colorScheme === "dark");
  await expectScheme(expected);
}
async function choose(name, scheme) {
  await page.getByRole("radio", { name, exact: true }).check();
  await expectScheme(scheme);
}
async function contrast(selector, background = selector, pseudo = null) {
  const { fg, bg } = await page.evaluate(([css, parent, pseudo]) => {
    const color = (sel, prop, state) => getComputedStyle(document.querySelector(sel), state)[prop];
    return { fg: color(css, "color", pseudo), bg: color(parent, "backgroundColor", pseudo) };
  }, [selector, background, pseudo]);
  const luminance = rgb => {
    assert.match(rgb, /^rgb\(/);
    return rgb.match(/\d+/g).reduce((sum, v, i) => {
      const n = Number(v) / 255;
      return sum + [0.2126, 0.7152, 0.0722][i] * (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
    }, 0);
  };
  const a = luminance(fg), b = luminance(bg);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  assert.ok(ratio >= 4.5, selector + " " + fg + " on " + bg + " contrast " + ratio);
  return { fg, bg, ratio: ratio.toFixed(2) };
}

try {
  const { createFlowServer } = await import("../apps/server/dist/server.js");
  git("init", "-b", "fixture");
  git("config", "user.name", "Flow Test");
  git("config", "user.email", "fixture@flow.local");
  git("config", "commit.gpgSign", "false");
  const source = version => Array.from({ length: 160 }, (_, i) =>
    "export const value" + i + " = " + (i % 6 === 1 ? version : i) + ";").join("\n") + "\n";
  writeFileSync(join(project, "sample.ts"), source(500));
  git("add", "sample.ts");
  git("commit", "-m", "Fixture");
  writeFileSync(join(project, "sample.ts"), source(600));
  const reservation = createServer();
  const port = await bindTestPort(reservation);
  await new Promise(resolve => reservation.close(resolve));
  server = await createFlowServer({ port, dataDir: join(dir, "runtime") });
  const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath: project });
  const { session } = await server.executeCommand({
    type: "session.create", providerId: "mock", policy: "plan_readonly", worktreeId: mainWorktree.id, title: "外观检查",
  });
  for (let i = 0; i < 60; i++) {
    server.store.insertSessionMessage({
      id: "row-" + i, sessionId: session.id, role: i % 2 ? "assistant" : "user", source: "chat",
      status: "completed", toolEvents: [], createdAt: new Date(1700000000000 + i * 1000).toISOString(),
      content: i % 2 ? "这是第 " + i + " 条回复。请检查 \u0060sample.ts\u0060 中的返回值。\n\n~~~ts\nexport const total = " +
        i + ";\n~~~\n\n[打开示例](sample.ts:2)" : "请帮我看一下第 " + i + " 个示例。",
    });
  }

  // Use a real PTY and a private Node REPL instead of an installed shell or agent.
  const repl = join(dir, "fixture.cjs");
  writeFileSync(repl, [
    'let count = 0;',
    'console.log("READY");',
    'require("node:readline").createInterface({ input: process.stdin }).on("line", line => {',
    '  if (!count) for (let i = 0; i < 160; i++) console.log("\\x1b[32mPASS\\x1b[0m Task " + i + " \\x1b[31mFAIL\\x1b[0m");',
    '  console.log("REPLY " + (++count) + " " + line + " PID " + process.pid);',
    '});',
  ].join("\n"));
  const create = server.ptys.createSession.bind(server.ptys);
  server.ptys.createSession = request => create({
    ...request, executable: undefined, terminalShell: { id: "powershell", file: process.execPath, args: [repl] },
  });
  const read = server.ptys.getScrollback.bind(server.ptys);
  const fit = server.ptys.resize.bind(server.ptys);
  let attaches = 0, resizes = 0;
  server.ptys.getScrollback = id => { attaches++; return read(id); };
  server.ptys.resize = (...args) => { resizes++; fit(...args); };
  await launch();
  await expectScheme("dark");
  const composer = page.getByRole("textbox", { name: "聊天输入框" }).first();
  const draft = "未发送的草稿 · Flow";
  await page.locator(".code-block").first().waitFor();
  await composer.fill(draft);
  await composer.evaluate(el => el.setSelectionRange(2, 6));
  await page.locator(".timeline").evaluate(el => { el.scrollTop = 1260; });
  await button("回到底部").waitFor();
  const at = await scroll(".timeline");
  for (const scheme of ["light", "dark"]) {
    await openAppearance();
    await choose(scheme === "light" ? "浅色" : "深色", scheme);
    await capture("settings-" + scheme);
    await contrast(".settings-window");
    await closeSettings();
    await focused(".composer textarea");
    assert.equal(await composer.inputValue(), draft);
    assert.deepEqual(await composer.evaluate(el => [el.selectionStart, el.selectionEnd]), [2, 6]);
    assert.deepEqual(await scroll(".timeline"), at);
    await system(scheme === "dark" ? "light" : "dark", scheme);
    const chat = await contrast(".from-agent .message-body", ".chat");
    const code = await contrast(".code-block code", ".code-block pre");
    const selection = await contrast(".message-body", ".message-body", "::selection");
    console.log(scheme, { chat, code, selection, at });
    await capture("chat-" + scheme);
  }
  const selectedCode = await page.locator('[data-message="row-11"] .code-block code').evaluate(el => {
    document.activeElement.blur();
    getSelection().selectAllChildren(el);
    return getSelection().toString();
  });
  assert.match(selectedCode, /total = 11/);
  await openAppearance(true);
  await choose("浅色", "light");
  await closeSettings();
  assert.equal(await page.evaluate(() => getSelection().toString()), selectedCode);
  assert.deepEqual(await scroll(".timeline"), at);
  await capture("chat-selection");
  await openAppearance();
  await resize(800, 600);
  assert.ok(await page.locator(".settings-scroll").evaluate(el => el.scrollWidth === el.clientWidth));
  await capture("settings-compact");
  const zoom = page.getByRole("slider", { name: "窗口缩放" });
  await zoom.press("End");
  await page.waitForFunction(() => innerWidth < 550);
  assert.ok(await page.locator(".settings-scroll").evaluate(el => el.scrollWidth === el.clientWidth));
  await capture("settings-zoom");
  await zoom.press("Home");
  await zoom.press("ArrowRight");
  await zoom.press("ArrowRight");
  await page.waitForFunction(() => innerWidth === 800);
  await resize(1460, 920);
  await choose("跟随系统", "light");
  await closeSettings();
  await key("Control+Shift+d");
  await page.locator(".pane").nth(1).waitFor();
  await key("Control+t");
  const terminal = page.locator(".xterm-helper-textarea");
  const rows = page.locator(".xterm-rows");
  await rows.filter({ hasText: "READY" }).waitFor();
  const record = server.ptys.listSessions()[0];
  const send = async (word, n) => {
    await terminal.focus();
    await page.keyboard.type(word);
    await key("Enter");
    const reply = "REPLY " + n + " " + word + " PID " + record.pid;
    await rows.filter({ hasText: reply }).waitFor();
    assert.ok(read(record.id).includes(reply));
    console.log(reply, "attachments", attaches);
  };
  await send("before", 1);
  const terminalNode = await terminal.elementHandle();
  const attached = attaches;
  assert.equal(attached, 1);
  await frame();
  const bottom = await scroll(".xterm-viewport");
  await key("Shift+PageUp");
  await frame();
  await key("Control+Shift+a");
  await page.locator(".xterm-selection > div").first().waitFor();
  const back = await scroll(".xterm-viewport");
  assert.ok(back[1] > 0 && back[1] < bottom[1]);
  const firstLine = await rows.locator("div").first().textContent();
  const reading = await scroll(".timeline");
  const visibleMessage = () => page.locator(".timeline").evaluate(el => {
    const top = el.getBoundingClientRect().top;
    return Array.from(el.querySelectorAll("[data-message]")).find(row => row.getBoundingClientRect().bottom > top)?.dataset.message;
  });
  const message = await visibleMessage();
  assert.ok(message);
  const resizeCount = resizes;
  for (const scheme of ["dark", "light"]) {
    await system(scheme);
    await focused(".xterm-helper-textarea");
    assert.equal(await rows.locator("div").first().textContent(), firstLine);
    assert.deepEqual(await scroll(".xterm-viewport"), back);
    assert.deepEqual(await scroll(".timeline"), reading);
    assert.ok(await page.locator(".xterm-selection > div").count());
    const tty = await contrast(".xterm-rows", ".xterm-viewport");
    const selected = await contrast(".xterm-rows > div span", ".xterm-selection > div");
    assert.equal(tty.bg, await style(".chat", "backgroundColor"));
    console.log(scheme, { tty, selected, back });
    await capture("terminal-" + scheme);
  }
  await openAppearance();
  await choose("深色", "dark");
  await closeSettings();
  await focused(".xterm-helper-textarea");
  assert.deepEqual(await scroll(".xterm-viewport"), back);
  assert.ok(await page.locator(".xterm-selection > div").count());
  assert.equal(resizes, resizeCount);
  console.log("Theme changes", { firstLine, message, resizes: resizes - resizeCount, attaches });
  await openAppearance();
  await choose("跟随系统", "light");
  const family = label => page.getByRole("combobox", { name: label, exact: true });
  await family("界面字体").selectOption("Segoe UI");
  await family("聊天字体").selectOption("Georgia");
  await family("代码字体").selectOption("Consolas");
  await family("终端字体").selectOption("Courier New");
  await page.getByRole("slider", { name: "终端字号" }).press("ArrowRight");
  await page.getByRole("slider", { name: "聊天字号" }).press("ArrowRight");
  await closeSettings();
  assert.ok(await terminalNode.evaluate(el => el.isConnected && el === document.activeElement));
  assert.equal(attaches, attached);
  assert.equal(server.ptys.listSessions()[0].pid, record.pid);
  assert.ok(server.ptys.listSessions()[0].cols !== record.cols || server.ptys.listSessions()[0].rows !== record.rows);
  assert.equal(await rows.locator("div").first().textContent(), firstLine);
  assert.ok(await page.locator(".xterm-selection > div").count());
  assert.equal(await composer.inputValue(), draft);
  assert.equal(await visibleMessage(), message);
  assert.match(await style(".workspace"), /^"?Segoe UI/);
  assert.match(await style(".message-body"), /^"?Georgia/);
  assert.equal(await style(".composer textarea"), await style(".message-body"));
  assert.equal(await style(".composer textarea", "fontSize"), "15px");
  assert.match(await style(".code-block code"), /^"?Consolas/);
  assert.match(await style(".xterm-rows"), /^"?Courier New/);
  assert.equal(await style(".xterm-rows", "fontSize"), "14px");
  assert.equal(await style(".message-body", "fontSize"), "15px");
  await send("after", 2);
  await capture("fonts");

  await key("Control+[");
  await key("Control+p");
  await page.getByLabel("搜索内容", { exact: true }).fill("sample.ts");
  await page.getByRole("option").filter({ hasText: "sample.ts" }).first().click();
  const editor = page.locator(".cm-content");
  await editor.waitFor();
  await focused(".cm-content");
  await key("Control+Home");
  await key("PageDown");
  await key("PageDown");
  await key("Home");
  await page.keyboard.insertText("unsaved");
  await key("Shift+Home");
  await frame();
  const editorNode = await editor.elementHandle();
  const editorScroll = await scroll(".cm-scroller");
  assert.ok(editorScroll[1] > 0);
  const editorState = async () => {
    assert.ok(await editorNode.evaluate(el => el.isConnected && document.activeElement === el));
    assert.equal(await page.evaluate(() => getSelection().toString()), "unsaved");
    assert.deepEqual(await scroll(".cm-scroller"), editorScroll);
    assert.ok(await button("保存文件 (Ctrl+S)").isEnabled());
  };
  await editorState();
  const syntax = [];
  for (const scheme of ["dark", "light"]) {
    await system(scheme);
    await editorState();
    await contrast(".cm-editor");
    syntax.push((await contrast(".cm-line span", ".cm-editor")).fg);
    const red = await contrast(".xterm-rows .xterm-fg-1", ".xterm-viewport");
    const green = await contrast(".xterm-rows .xterm-fg-2", ".xterm-viewport");
    assert.notEqual(red.fg, green.fg);
    console.log(scheme, { red, green, editorScroll });
    await contrast(".cm-line span", ".cm-line span", "::selection");
    await capture("editor-" + scheme);
  }
  assert.notEqual(syntax[0], syntax[1]);
  await openAppearance();
  await choose("深色", "dark");
  await closeSettings();
  await editorState();
  await openAppearance();
  await family("代码字体").selectOption("custom:");
  const custom = page.getByRole("textbox", { name: "自定义代码字体" });
  await custom.fill("bad, name");
  assert.ok(await button("应用字体").isDisabled());
  await custom.press("Escape");
  assert.equal(await family("代码字体").inputValue(), "Consolas");
  await family("代码字体").selectOption("custom:");
  await custom.fill("Flow Missing Font 26");
  await button("应用字体").click();
  await page.getByRole("slider", { name: "编辑器字号" }).press("ArrowRight");
  await choose("跟随系统", "light");
  await closeSettings();
  assert.match(await style(".cm-scroller"), /^"Flow Missing Font 26".*Consolas, monospace$/);
  assert.equal(await style(".cm-scroller", "fontSize"), "14px");
  assert.ok(await page.locator(".cm-scroller").evaluate(el => {
    const { fontFamily, fontSize } = getComputedStyle(el);
    const ctx = document.createElement("canvas").getContext("2d");
    const measure = family => {
      ctx.font = fontSize + " " + family;
      return ctx.measureText("Aa 123 iW 示例").width;
    };
    return measure(fontFamily) === measure(fontFamily.slice(fontFamily.indexOf(",") + 1));
  }), "An unavailable family should render with the default code font");
  assert.equal(await page.evaluate(() => getSelection().toString()), "unsaved");
  await key("Control+z");
  await page.waitForFunction(() => document.querySelector(".editor-header button[aria-label^=保存文件]").disabled);
  assert.ok(!(await editor.innerText()).includes("unsaved"));
  await send("again", 3);
  assert.equal(attaches, attached);

  await key("Control+[");
  await key("Control+Shift+g");
  await page.locator(".change-list button").filter({ hasText: "sample.ts" }).click();
  await button("对照与评审").click();
  await page.locator(".patch-cell.added").first().waitFor();
  await page.locator(".patch-scroll").evaluate(el => { el.scrollTop = 298; });
  const diffScroll = await scroll(".patch-scroll");
  assert.ok(diffScroll[1] > 0);
  for (const scheme of ["dark", "light"]) {
    await system(scheme);
    assert.deepEqual(await scroll(".patch-scroll"), diffScroll);
    for (const css of [".diff-output ", ".patch-cell"]) {
      const add = await contrast(css + ".added");
      const remove = await contrast(css + ".removed");
      assert.notEqual(add.bg, remove.bg);
      assert.notEqual(add.fg, remove.fg);
      console.log(scheme, css, { add, remove });
    }
    await capture("diff-" + scheme);
  }
  // The rail button used to count as a click outside the floating terminal.
  await key("Control+Alt+a");
  const floating = page.getByRole("complementary", { name: "浮动终端" });
  await floating.locator(".xterm-rows").filter({ hasText: "READY" }).waitFor();
  const floatingNode = await floating.locator(".xterm-helper-textarea").elementHandle();
  const withFloating = attaches;
  assert.equal(withFloating, attached + 1);
  await floatingNode.focus();
  await openAppearance(true);
  await choose("深色", "dark");
  await closeSettings();
  assert.ok(await floatingNode.evaluate(el => el.isConnected && el === document.activeElement));
  await openAppearance();
  await choose("跟随系统", "light");
  await closeSettings();
  assert.ok(await floatingNode.evaluate(el => el.isConnected && el === document.activeElement));
  assert.equal(attaches, withFloating);
  await capture("floating");
  await key("Control+Alt+a");
  await floating.waitFor({ state: "hidden" });
  const before = await prefs();
  assert.equal(before.theme, "system");
  await app.close();
  await launch();
  await system("dark");
  await system("light");
  const after = await prefs();
  for (const field of ["theme", "uiFontFamily", "chatFontFamily", "codeFontFamily", "terminalFontFamily",
    "chatFont", "terminalFont", "editorFont"]) assert.equal(after[field], before[field], field);
  await page.getByRole("tab", { name: "外观检查" }).first().click();
  const restored = page.getByRole("textbox", { name: "聊天输入框" }).first();
  assert.equal(await restored.inputValue(), draft);
  assert.match(await style(".composer textarea"), /^"?Georgia/);
  await capture("restart");
  await openAppearance();
  assert.ok(await page.getByRole("radio", { name: "跟随系统" }).isChecked());
  await family("聊天字体").selectOption("custom:");
  await page.getByRole("textbox", { name: "自定义聊天字体" }).fill("未应用的字体");
  await button("恢复默认字体与字号").click();
  assert.equal(await page.locator(".custom-font").count(), 0);
  const defaults = await prefs();
  assert.equal(defaults.theme, "system");
  assert.equal(defaults.zoom, before.zoom);
  assert.deepEqual([defaults.chatFont, defaults.editorFont, defaults.terminalFont], [14, 13, 13]);
  for (const field of ["uiFontFamily", "chatFontFamily", "codeFontFamily", "terminalFontFamily"]) {
    assert.equal(defaults[field], "");
  }
  assert.equal(await family("终端字体").inputValue(), "");
  await closeSettings();
  assert.deepEqual(errors, []);
  rmSync(join(output, "failure.png"), { force: true });
  console.log("Appearance checks passed");
} catch (error) {
  if (page) await capture("failure").catch(() => {});
  throw error;
} finally {
  await app?.close().catch(() => {});
  await server?.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 });
}
