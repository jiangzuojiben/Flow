import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";
import { createFlowServer } from "../apps/server/dist/server.js";
import { bindTestPort } from "./test-port.mjs";

// Run after npm run build. All changes, even the partially staged file, live
// in this disposable repository. No agent or remote connection is required.
const root = mkdtempSync(join(tmpdir(), "flow-history-check-"));
const repo = join(root, "Flow");
const output = resolve("output/playwright");
const git = (...args) => execFileSync("git", args, {
  cwd: repo, windowsHide: true, stdio: "pipe", encoding: "utf8",
}).trim();
const write = (path, text) => writeFileSync(join(repo, path), text + "\n");
const commit = message => {
  git("add", ".");
  git("commit", "-m", message);
  return git("rev-parse", "HEAD");
};
let app, server;
try {
  mkdirSync(repo);
  mkdirSync(output, { recursive: true });
  git("init", "-b", "main");
  git("config", "user.name", "Flow UI");
  git("config", "user.email", "test@flow.local");
  git("config", "commit.gpgSign", "false");
  write("说明 文档.md", "初始版本");
  const first = commit("创建文档");
  git("switch", "-c", "feature");
  write("说明 文档.md", "已提交的文档");
  const edited = commit("修订说明");
  git("switch", "-c", "topic");
  write("theme.css", ".theme { color: blue; }");
  commit("调整主题");
  git("switch", "feature");
  write("title.ts", "export const title = 'Flow';");
  commit("增加标题");
  git("merge", "--no-ff", "topic", "-m", "合并主题");
  const head = git("rev-parse", "HEAD");
  write("说明 文档.md", "仅暂存");
  git("add", "说明 文档.md");
  write("说明 文档.md", "工作区后续编辑");
  write("local.txt", "本地草稿");
  const index = () => readFileSync(join(repo, ".git", "index"));
  const before = index();

  const reservation = createServer();
  const port = await bindTestPort(reservation);
  await new Promise(resolve => reservation.close(resolve));
  server = await createFlowServer({ port, dataDir: join(root, "runtime") });
  server.sessions.createSession = () => { throw new Error("Git history must not start an agent"); };
  await server.executeCommand({ type: "project.import", repoPath: repo });
  const env = { ...process.env, FLOW_E2E: "1", FLOW_SERVER_URL: "http://127.0.0.1:" + port };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_SMOKE_TEST;
  app = await electron.launch({
    executablePath: electronPath, args: [resolve("apps/desktop/dist-electron/main.cjs"), "--user-data-dir=" + join(root, "profile")],
    env, timeout: 20000,
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const mutations = [];
  page.on("request", request => {
    if (!request.url().endsWith("/api/command")) return;
    const { type } = request.postDataJSON();
    if (["worktree.switchBranch", "worktree.stage", "worktree.commit", "worktree.checkpoint"].includes(type)) mutations.push(type);
  });
  page.setDefaultTimeout(10000);
  const panel = page.getByRole("complementary", { name: "右侧边栏" });
  const button = name => panel.getByRole("button", { name, exact: true });
  const graph = panel.getByRole("group", { name: "提交图" });
  const list = panel.getByRole("group", { name: "历史变更文件" });
  const file = path => list.getByTitle(path, { exact: true });
  const patch = text => panel.getByLabel("文件差异", { exact: true }).filter({ hasText: text }).waitFor();
  const capture = async name => {
    await page.evaluate(() => document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))));
    const bounds = await panel.boundingBox();
    const png = await app.evaluate(async ({ BrowserWindow }, rect) => {
      const win = BrowserWindow.getAllWindows()[0];
      const image = await win.webContents.capturePage(rect, { stayHidden: true, stayAwake: true });
      return image.toPNG().toString("base64");
    }, Object.fromEntries(Object.entries(bounds).map(([k, v]) => [k, Math.round(v)])));
    writeFileSync(join(output, name + ".png"), Buffer.from(png, "base64"));
  };
  const checkReadonly = async () => {
    await panel.getByText("只读", { exact: false }).first().waitFor();
    for (const name of ["暂存与提交", "创建 Git 检查点", "对照与评审", "在编辑器中打开"]) {
      assert.equal(await button(name).count(), 0);
    }
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.deepEqual(index(), before);
  };
  await page.getByRole("textbox", { name: "聊天输入框" }).waitFor();
  await page.keyboard.press("Control+Shift+g");
  await panel.locator(".added").filter({ hasText: "工作区后续编辑" }).waitFor();
  await button("暂存与提交").waitFor();
  await button("分支差异").click();
  await file("说明 文档.md").click();
  await patch("+已提交的文档");
  assert.equal(await list.getByRole("button").count(), 3);
  assert.doesNotMatch(await panel.innerText(), /本地草稿|工作区后续编辑|仅暂存/);
  await checkReadonly();
  await capture("history-branch");
  await panel.getByRole("combobox", { name: "对比分支" }).selectOption("refs/heads/topic");
  await patch("+export const title");
  assert.equal(await list.getByRole("button").count(), 1);
  await button("指定提交").click();
  await patch("+.theme");
  await panel.getByText(/第一父提交/).waitFor();
  assert.equal(await graph.getByRole("button").count(), 5);
  assert.ok(await graph.locator("svg path").count() > 5);
  await checkReadonly();
  await capture("history-graph");
  await graph.getByRole("button").filter({ hasText: "修订说明" }).click();
  await patch("-初始版本");
  await button("放大文件差异").click();
  const modal = page.getByRole("dialog", { name: "只读文件差异" });
  await modal.getByText("+已提交的文档", { exact: true }).waitFor();
  await modal.getByText(/^diff --git /).waitFor();
  await page.keyboard.press("Escape");
  await modal.waitFor({ state: "hidden" });
  const filter = panel.getByRole("textbox", { name: "筛选提交" });
  await filter.fill(first.slice(0, 8));
  await filter.press("Enter");
  await patch("+初始版本");
  await panel.getByText(/空树/).waitFor();
  assert.equal(await graph.getByRole("button", { pressed: true }).count(), 1);
  await filter.fill("修订");
  assert.equal(await graph.getByRole("button").count(), 1);
  await filter.press("ArrowDown");
  assert.ok(await graph.getByRole("button").evaluate(button => button === document.activeElement));
  await page.keyboard.press("Enter");
  await patch("+已提交的文档");
  await panel.getByText(new RegExp("→ " + edited.slice(0, 8))).waitFor();
  await button("刷新源代码管理").click();
  await patch("+已提交的文档");
  await checkReadonly();
  const resize = async (width, height) => {
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), [width, height]);
    await page.waitForFunction(w => Math.abs(window.innerWidth - w) < 2, width);
  };
  await resize(820, 500);
  const seam = page.getByRole("separator", { name: "调整右侧边栏宽度" });
  for (let i = 0; i < 6; i++) await seam.press("ArrowRight");
  assert.equal((await panel.boundingBox()).width, 276);
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
  await capture("history-compact");
  for (const region of [graph, panel.getByRole("region", { name: "文件差异" })]) {
    assert.ok(await region.evaluate(el => {
      const row = el.querySelector('[aria-pressed="true"], .added').getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return row.top >= box.top && row.bottom <= box.bottom + 1;
    }), "Compact sidebar should keep the selection and added line visible");
  }
  await resize(1460, 920);
  await button("未提交改动").click();
  await panel.locator(".added").filter({ hasText: "本地草稿" }).waitFor();
  await panel.getByTitle("说明 文档.md", { exact: true }).click();
  await button("对照与评审").click();
  await button("指定提交").click();
  await patch("+.theme");
  await page.getByRole("button", { name: "查看评审意见" }).click();
  await panel.locator('.change-list [aria-pressed="true"]').filter({ hasText: "说明 文档.md" }).waitFor();
  await button("分支差异").click();
  await file("theme.css").waitFor();
  await page.getByTitle("查看更改", { exact: true }).click();
  await button("未提交改动").and(panel.locator('[aria-pressed="true"]')).waitFor();
  await button("暂存与提交").click();
  const commitDialog = page.getByRole("dialog", { name: "暂存与提交" });
  // A partially staged file appears in both lists. Neither whole-file action is safe.
  for (const action of ["取消暂存", "暂存"]) {
    const toggle = page.getByRole("button", { name: action + " 说明 文档.md", exact: true });
    const row = commitDialog.locator(".index-row").filter({ has: toggle });
    await row.getByText("部分暂存", { exact: true }).waitFor();
    assert.ok(await row.getByRole("button").isDisabled());
  }
  const staged = commitDialog.locator(".index-diff").filter({ hasText: "将要提交的变更" });
  const unstaged = commitDialog.locator(".index-diff").filter({ hasText: "未暂存的变更" });
  await staged.getByText("+仅暂存", { exact: true }).waitFor();
  assert.doesNotMatch(await staged.innerText(), /工作区后续编辑/);
  await unstaged.getByText("-仅暂存", { exact: true }).waitFor();
  await unstaged.getByText("+工作区后续编辑", { exact: true }).waitFor();
  assert.deepEqual(index(), before);
  assert.deepEqual(mutations, []);
  assert.equal(git("branch", "--show-current"), "feature");
  assert.deepEqual(errors, []);
  console.log("Git history, scope switching and index preservation passed");
} finally {
  await app?.close();
  await server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
