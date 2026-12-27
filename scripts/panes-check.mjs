import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

// Run after npm run build. Only the temporary worktree, runtime and profile
// below are reused across launches. No agent or user-supplied command is run.
const dir = mkdtempSync(join(tmpdir(), "flow-panes-"));
const project = join(dir, "Example");
mkdirSync(project);
writeFileSync(join(project, "app.ts"), "export const name = 'Flow';\n");
const errors = [];
let server, app, page;

async function startRuntime() {
  const socket = createServer();
  const port = await bindTestPort(socket);
  await new Promise(resolve => socket.close(resolve));
  server = await createFlowServer({ port, dataDir: join(dir, "runtime") });
  server.sessions.createSession = () => { throw new Error("No agent sessions in the pane fixture"); };
}

async function launch() {
  const env = { ...process.env, FLOW_SERVER_URL: "http://127.0.0.1:" + server.port, FLOW_E2E: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, env, timeout: 20000,
    args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(dir, "profile")],
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => errors.push(error.message));
  await resize(1460, 920);
  await page.locator(".pane.focused").waitFor();
}

async function resize(width, height) {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), [width, height]);
  await page.waitForFunction(w => Math.abs(innerWidth - w) < 2, width);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function capture(name) {
  if (!process.argv.includes("--screenshots")) return;
  const output = resolve("output/playwright");
  mkdirSync(output, { recursive: true });
  await page.screenshot({ path: join(output, name + ".png"),
    style: ".terminal-body, .host-label { visibility: hidden }" });
}

const pane = index => page.locator(".pane").nth(index);
const button = (name, parent = page) => parent.getByRole("button", { name, exact: true });
const press = key => page.keyboard.press(key);
const layout = () => page.evaluate(() => JSON.parse(localStorage.getItem("flow.workbench.v1")).state.layouts[localStorage.getItem("flow.selected")]);
const focused = (index, field) => page.waitForFunction(([index, field]) => {
  const pane = document.querySelectorAll(".pane")[index];
  return pane?.classList.contains("focused") && document.activeElement === pane.querySelector(field);
}, [index, field]);
const command = async (index, name) => {
  await button("窗格操作", pane(index)).click();
  await page.getByRole("menuitem", { name }).click();
};
const chat = ".composer textarea";
const shell = ".xterm-helper-textarea";
const editor = ".cm-content";
const draft = "左边的未发送草稿";
const seam = axis => page.locator(".pane-seam .resize-" + axis);
async function dragSeam(axis, delta) {
  const box = await seam(axis).boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 3;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + (axis === "x" ? delta : 0), y + (axis === "y" ? delta : 0), { steps: 6 });
  await page.mouse.up();
}
async function checkThree() {
  await pane(0).locator(chat).waitFor();
  await pane(1).locator(shell).waitFor({ state: "attached" });
  await focused(2, editor);
  assert.equal(await pane(0).locator(chat).inputValue(), draft);
  const [a, b, c] = await Promise.all([0, 1, 2].map(i => pane(i).boundingBox()));
  assert.equal(a.x + a.width, b.x);
  assert.equal(a.y, b.y);
  assert.equal(b.x, c.x);
  assert.equal(b.y + b.height, c.y);
  assert.equal(a.height, b.height + c.height);
  assert.equal(await page.locator(".pane .native-inset").count(), 1);
  assert.equal(await button("切换右侧边栏 (Ctrl+L)", pane(1)).count(), 1);
}

try {
  await startRuntime();
  await server.executeCommand({ type: "project.import", repoPath: project });
  await launch();
  console.log("Checking nested splits using terminal and editor tabs");
  await pane(0).locator(chat).fill(draft);
  await press("Control+t");
  await focused(0, shell);
  await pane(0).getByRole("tab", { selected: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "移至右侧新窗格" }).click();
  await focused(1, shell);
  const terminal = server.ptys.listSessions()[0].id;
  await press("Control+p");
  await page.getByLabel("搜索内容", { exact: true }).fill("app.ts");
  await page.getByRole("option").filter({ hasText: "app.ts" }).click();
  await focused(1, editor);
  await command(1, "移至下方新窗格");
  await checkThree();

  console.log("Checking a dirty editor dragged to the center and lower edge of a pane");
  await press("Control+End");
  await page.keyboard.insertText("// unsaved");
  await pane(2).locator(".modified").waitFor();
  await pane(2).getByRole("tab").dragTo(pane(1).getByRole("tabpanel"));
  await focused(1, editor);
  assert.match(await pane(1).locator(editor).innerText(), /unsaved/);
  const target = pane(1).getByRole("tabpanel");
  const box = await target.boundingBox();
  await pane(1).getByRole("tab", { name: "app.ts" }).dragTo(target, {
    targetPosition: { x: box.width / 2, y: box.height - 20 },
  });
  await checkThree();
  assert.match(await pane(2).locator(editor).innerText(), /unsaved/);
  await press("Control+z");
  await pane(2).locator(".modified").waitFor({ state: "hidden" });
  assert.equal(server.ptys.listSessions()[0].id, terminal);

  console.log("Checking pointer and keyboard resizing, including reset");
  await dragSeam("x", -90);
  await dragSeam("y", 64);
  assert.ok(await pane(2).locator(editor).evaluate(el => el === document.activeElement), "Resizing took editor focus");
  const saved = await layout();
  assert.ok(saved.ratio < 0.45 && saved.tree.second.ratio > 0.55);
  assert.equal(saved.ratio, saved.tree.ratio);
  await seam("y").press("ArrowUp");
  assert.ok((await layout()).tree.second.ratio < saved.tree.second.ratio);
  await seam("y").dblclick();
  assert.equal((await layout()).tree.second.ratio, 0.5);
  await dragSeam("y", 64);
  await pane(2).locator(editor).click();
  assert.deepEqual((await layout()).tree, saved.tree);
  await capture("nested-panes");

  console.log("Checking expansion, traversal, a narrow viewport and the floating terminal");
  await command(2, "展开窗格");
  await focused(2, editor);
  await button("还原窗格 (Ctrl+Shift+Enter)").click();
  await focused(2, editor);
  await press("Control+Shift+Enter");
  assert.equal(await page.locator(".pane:visible").count(), 1);
  await press("Control+BracketRight");
  await focused(0, chat);
  await press("Control+BracketRight");
  await focused(1, shell);
  await press("Control+BracketLeft");
  await focused(0, chat);
  await press("Control+Shift+Enter");
  await command(0, "上一个窗格");
  await focused(2, editor);
  await resize(800, 560);
  await checkThree();
  await capture("nested-panes-compact");
  for (const i of [0, 1, 2]) {
    const box = await button("窗格操作", pane(i)).boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 800 && box.y + box.height < 560);
  }
  assert.deepEqual((await layout()).tree, saved.tree);
  await resize(1460, 920);
  await press("Control+Alt+a");
  await page.waitForFunction(() => document.activeElement === document.querySelector(".floating-terminal .xterm-helper-textarea"));
  assert.equal((await layout()).groups.length, 3);
  await press("Control+Alt+a");
  await focused(2, editor);

  console.log("Checking cross-group drag with a real DataTransfer and a live terminal");
  await press("Control+Shift+d");
  await focused(3, chat);
  await pane(3).locator(chat).fill("跨组草稿");
  await pane(3).getByRole("tab").dragTo(pane(0).getByRole("tab"));
  await focused(0, chat);
  assert.equal(await pane(0).locator(chat).inputValue(), "跨组草稿");
  assert.equal((await layout()).groups.length, 3);
  assert.deepEqual((await layout()).tree, saved.tree);
  await press("Control+w");
  assert.equal(await pane(0).locator(chat).inputValue(), draft);
  await press("Control+BracketLeft");
  await checkThree();
  await page.waitForFunction(() => Object.values(JSON.parse(localStorage.getItem("flow.prompt-text.v1") || "{}")).includes("跨组草稿"));

  console.log("Checking application relaunch, closing the final group and cold runtime recovery");
  await app.close();
  await launch();
  await checkThree();
  assert.equal((await layout()).groups[1].active, terminal);
  assert.deepEqual((await layout()).tree, saved.tree);
  assert.equal(server.ptys.listSessions().length, 2);
  const floating = (await layout()).floating.id;
  await press("Control+Alt+a");
  await button("移入工作区标签").click();
  await focused(2, shell);
  assert.equal((await layout()).groups[2].active, floating);
  assert.equal((await layout()).floating, undefined);
  await press("Control+w");
  await button("关闭终端", page.getByRole("dialog")).click();
  await focused(2, editor);
  assert.deepEqual(server.ptys.listSessions().map(t => t.id), [terminal]);
  const originalShell = await pane(1).locator(shell).elementHandle();
  await press("Control+BracketRight");
  await focused(0, chat);
  await press("Alt+Shift+d");
  await focused(1, chat);
  assert.equal((await layout()).groups.length, 4);
  await press("Control+w");
  await focused(0, chat);
  assert.deepEqual((await layout()).tree, saved.tree);
  assert.ok(await originalShell.evaluate(field => field.isConnected));
  await press("Control+BracketLeft");
  await focused(2, editor);
  await press("Control+w");
  await focused(1, shell);
  const pair = await layout();
  assert.equal(pair.groups.length, 2);
  assert.equal(pair.ratio, saved.ratio);
  assert.equal(pair.focused, 1);
  await app.close();
  await server.close();
  await startRuntime();
  await launch();
  assert.equal(server.ptys.listSessions().length, 0);
  assert.equal((await layout()).focused, 1);
  assert.deepEqual((await layout()).tree, pair.tree);
  assert.equal(await pane(0).locator(chat).inputValue(), draft);
  await button("在此窗格新建终端", pane(1)).click();
  await focused(1, shell);
  assert.equal(server.ptys.listSessions().length, 1);
  assert.notEqual((await layout()).groups[1].active, terminal);
  assert.deepEqual((await layout()).tree, pair.tree);

  console.log("Checking terminal splits, numbered move actions and merging all panes");
  await command(1, "向下拆分");
  await focused(2, shell);
  const terminals = server.ptys.listSessions().map(t => t.id);
  assert.equal(terminals.length, 2);
  assert.deepEqual((await layout()).groups.slice(1).map(g => g.active).sort(), [...terminals].sort());
  await command(0, "移至窗格 3");
  await focused(1, chat);
  assert.equal(await pane(1).locator(chat).inputValue(), draft);
  assert.equal((await layout()).tree.direction, "down");
  await command(1, "合并窗格");
  await focused(0, chat);
  const merged = await layout();
  assert.equal(merged.groups.length, 1);
  assert.equal(merged.tree, undefined);
  assert.deepEqual(merged.groups[0].tabs.map(t => t.id).sort(), [...terminals, saved.groups[0].active].sort());
  assert.deepEqual(server.ptys.listSessions().map(t => t.id), terminals);
  assert.deepEqual(errors, []);
  console.log("Flow nested pane checks passed");
} finally {
  await app?.close().catch(() => {});
  await server?.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}
