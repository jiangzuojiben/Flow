// Run after building the desktop and server. All test data stays under this checkout.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

mkdirSync(resolve("output"), { recursive: true });
const home = mkdtempSync(resolve("output/flow-project-check-"));
Object.assign(process.env, {
  TMP: home, TEMP: home, TMPDIR: home, HOME: home, USERPROFILE: home,
  APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, CODEX_HOME: home,
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file", FLOW_ALLOW_MULTI_INSTANCE: "1",
});
delete process.env.FLOW_TEST_ONBOARDING;
delete process.env.FLOW_TEST_SPLASH;
const { withDesktopHarness } = await import("./desktop-check-harness.mjs");
await withDesktopHarness({ failureName: "project-experience" }, async ({
  app, page, button, item, snapshot, until, dir, project, dialog, importProjectViaPath, composer,
}) => {
  await importProjectViaPath();
  const first = snapshot().projects[0];
  const name = "Local Clone";
  // Confirm only this isolated local source and destination. Never launch an external editor.
  await app.evaluate(({ dialog }, paths) => {
    dialog.showMessageBox = async (_window, options) => ({
      response: paths.every(path => options.detail?.includes(path)) ? 1 : 0,
    });
  }, [project, join(dir, name)]);
  await button("添加项目或工作区").click();
  await item("新建或克隆项目").click();
  await dialog.getByLabel("创建方式").selectOption("clone");
  await dialog.getByLabel("仓库来源").fill(project);
  await dialog.getByLabel("父目录").fill(dir);
  await dialog.getByLabel("新目录名").fill(name);
  assert.equal(snapshot().projects.length, 1);
  await button("确认克隆并添加", dialog).click();
  await dialog.waitFor({ state: "hidden", timeout: 20000 });
  const clone = snapshot().projects.find(p => p.name === name);
  assert.ok(clone?.isGitRepo);
  assert.equal(resolve(clone.repoPath), join(dir, name));

  await button("应用菜单").click();
  await item("新建工作区").click();
  await dialog.getByLabel("名称", { exact: true }).fill("feature/navigation");
  await dialog.getByLabel("备注").fill("unsubmitted");
  await dialog.getByLabel("目标项目").selectOption(first.id);
  await button("使用预填", dialog).click();
  await dialog.getByLabel("名称", { exact: true }).fill("branch sample");
  await dialog.getByLabel("首条任务").selectOption("mock");
  assert.equal(await dialog.getByLabel("任务草稿").inputValue(), "unsubmitted");
  await dialog.getByLabel("创建后继续新建").check();
  await button("创建工作区", dialog).click();
  await dialog.getByText(/已创建 branch sample/).waitFor();
  assert.equal(await dialog.getByLabel("首条任务").inputValue(), "");
  assert.equal(await dialog.getByLabel("备注").inputValue(), "");
  await button("取消", dialog).click();
  await until(async () => await composer.inputValue() === "unsubmitted", "Expected unsent draft");
  const tree = snapshot().worktrees.find(w => w.name === "branch sample");
  assert.equal(tree.projectId, first.id);
  assert.equal(tree.baseRef, "feature/navigation");
  assert.equal(snapshot().agentSessions.length, 0);

  for (const [label, path] of [[first.name + " 的项目操作", first.repoPath], [tree.name + " 的工作区操作", tree.path]]) {
    // The action buttons are only interactive while the row is hovered or focused.
    await button(label).focus();
    await button(label).click();
    await item("用外部编辑器打开").click();
    assert.ok((await dialog.innerText()).includes(path));
    assert.equal(await button("打开", dialog).isDisabled(), true);
    await button("取消", dialog).click();
  }
  console.log("Verified local clone, project switching, unsent draft and editor paths");
});

await withDesktopHarness({ failureName: "project-guards" }, async ctx => {
  const { app, page, server, dialog, press, button, item, snapshot, importProjectViaPath, project, notes, dir, shot, resize } = ctx;
  await importProjectViaPath();
  const first = snapshot().projects[0];
  const { ticket } = await server.executeCommand({ type: "ticket.create", projectId: first.id,
    title: "验证键盘选择", priority: "P1", useCase: "传入已知工单", acceptance: ["可改写"] });
  const sent = [];
  page.on("request", req => {
    if (req.method() !== "POST" || !req.url().endsWith("/api/command")) return;
    if (req.postDataJSON()?.type === "session.send") sent.push(req.postDataJSON());
  });
  await resize(1050, 700);
  await press("Control+n");
  const name = dialog.getByPlaceholder("工作区名称");
  await name.fill("#" + ticket.id);
  await button("使用预填", dialog).click();
  assert.equal(await name.inputValue(), ticket.title);
  assert.match(await dialog.getByLabel(/来源/).inputValue(), new RegExp(ticket.id));
  await name.fill("自定义名称");
  await dialog.getByLabel("首条任务").selectOption("mock");
  await dialog.getByLabel("任务草稿").fill("待用户发送的任务");
  await page.waitForTimeout(150);
  await shot("orca-create-compact");
  await button("创建工作区", dialog).click();
  await dialog.waitFor({ state: "hidden", timeout: 25000 });
  const created = snapshot().worktrees.find(w => w.name === "自定义名称");
  assert.equal(created?.projectId, first.id);
  assert.ok(created.comment?.includes(ticket.id));
  await ctx.until(async () => (await ctx.composer.evaluate(el => el.value ?? el.innerText)).trim() === "待用户发送的任务",
    "The prepared first prompt must be visible");
  await press("Control+n");
  await name.fill("https://example.invalid/proj/issues/98?ignore=deliberatelyUnstored#comment");
  await button("使用预填", dialog).click();
  assert.equal(await dialog.getByLabel(/来源/).inputValue(), "https://example.invalid/proj/issues/98");
  assert.equal(await dialog.getByLabel("首条任务").inputValue(), "");
  await button("取消", dialog).click();
  assert.deepEqual(sent, []);
  assert.equal(snapshot().agentSessions.length, 0);
  console.log("Ticket source, editable title, Ctrl+N, compact dialog, draft isolation and offline URL passed");
  await resize(1460, 920);

  await app.evaluate(({ dialog }, allowOnly) => {
    dialog.showMessageBox = async (_window, options) => ({
      response: options.detail?.endsWith(allowOnly) ? 1 : 0,
    });
  }, join(dir, "本地项目"));
  const marker = join(notes, "keep.txt");
  writeFileSync(marker, "original");
  await button("添加项目或工作区").click();
  await item("新建或克隆项目").click();
  const kind = dialog.getByLabel("创建方式");
  const target = dialog.getByLabel("新目录名");
  const warning = dialog.getByRole("alert");
  await kind.selectOption("clone");
  await dialog.getByLabel("仓库来源").fill(project);
  await dialog.getByLabel("父目录").fill(dir);
  await target.fill("Local Notes");
  await button("确认克隆并添加", dialog).click();
  await warning.filter({ hasText: "目标已存在" }).waitFor();
  assert.equal(readFileSync(marker, "utf8"), "original");
  assert.equal(snapshot().projects.length, 1);
  await target.fill("取消的项目");
  await button("确认克隆并添加", dialog).click();
  await warning.filter({ hasText: "已取消" }).waitFor();
  assert.equal(snapshot().projects.length, 1);
  assert.equal(existsSync(join(dir, "取消的项目")), false);
  await kind.selectOption("git");
  await target.fill("本地项目");
  await button("确认创建并添加", dialog).click();
  await dialog.waitFor({ state: "hidden", timeout: 20000 });
  assert.ok(existsSync(join(dir, "本地项目", ".git", "HEAD")));
  assert.ok(snapshot().projects.some(p => resolve(p.repoPath) === join(dir, "本地项目") && p.isGitRepo));
  assert.equal(snapshot().projects.length, 2);
  console.log("Conflict preserved originals, cancellation left no registration, new Git project imported");
});
