// Run against an isolated Electron window and real disposable Git worktrees.
// All authenticated operations stop at the in-process GitHub boundary.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { withDesktopHarness } from "./desktop-check-harness.mjs";
import { checkRun, mockGithub, rollup } from "./delivery-github.mjs";

const fixtures = [mockGithub(), mockGithub(), mockGithub()];
const [github] = fixtures;
const api = req => {
  const ref = req.body?.variables?.headRef;
  const target = ref ? fixtures.find(f => "refs/heads/" + f.source === ref) : github;
  assert.ok(target, "Only managed source branches are queried");
  return target.api(req);
};

await withDesktopHarness({ failureName: "delivery-failure", githubApi: api }, async ctx => {
  const { page, server, project, dir, resize, shot, button, item, until, count, snapshot, press } = ctx;
  page.setDefaultTimeout(20000);
  const cmd = server.executeCommand;
  const git = (cwd, ...args) => {
    assert.ok(!relative(dir, cwd).startsWith(".."));
    return execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8", stdio: "pipe" }).trim();
  };
  const main = (...args) => git(project, ...args);
  const title = "任务队列 · 并行开发";
  const jobs = ["支持优先队列", "限制同时执行的任务", "补充边界测试"];
  const write = (file, value) => writeFileSync(join(project, file), value);
  mkdirSync(join(project, ".github"));
  write("package.json", JSON.stringify({ private: true, name: "flow-queue", version: "1.0.0", scripts: {
    typecheck: "node --check verify.cjs", test: "node verify.cjs", build: "node --check verify.cjs",
  } }));
  write("verify.cjs", [
    "const fs = require('node:fs');",
    "if (!fs.existsSync('priority.txt') && fs.existsSync('capacity.txt')) {",
    "  console.error('capacity.test.ts · expected 3 simultaneous jobs, got 4'); process.exit(1);",
    "}",
    "console.log('PASS  queue.test.ts · 保持同优先级任务的入队顺序');",
    "console.log('PASS  queue.test.ts · 优先执行紧急任务');",
    "console.log('Tests  2 passed · 0 failed');",
  ].join("\n"));
  write(".github/pull_request_template.md", "## 目标与范围\n\n<!-- 说明行为变化 -->\n\n## 验证\n\n## 风险与回退\n");
  main("add", "."); main("commit", "-m", "test: prepare queue regression");
  const base = main("rev-parse", "HEAD");
  main("remote", "add", "origin", "https://github.com/flow-demo/queue.git");
  await cmd({ type: "agents.update", change: { kind: "defaults", patch: { preferred: "mock", surface: "chat" } } });
  const { mainWorktree } = await cmd({ type: "project.import", name: "Flow", repoPath: project });
  const worktreeId = mainWorktree.id;
  const mock = server.sessions.adapters.get("mock");
  mock.runTurn = async (req, emit) => {
    const task = req.prompt.match(/你的任务 · (.+)/)?.[1];
    const i = jobs.indexOf(task);
    assert.ok(i >= 0 && req.cwd !== project && !relative(dir, req.cwd).startsWith(".."));
    writeFileSync(join(req.cwd, ["priority.txt", "capacity.txt", "coverage.txt"][i]), task);
    if (!i) {
      const file = join(req.cwd, "src", "queue.ts");
      writeFileSync(file, readFileSync(file, "utf8")
        .replace("title: string", "title: string; urgent?: boolean")
        .replace(/  const index = jobs.length - 1;\s*return jobs\[index\];/,
          "  const urgent = jobs.find(job => job.urgent);\n  return urgent ?? jobs[0];"));
    }
    git(req.cwd, "add", "-A");
    git(req.cwd, "commit", "-m", "feat(queue): " + task);
    emit({ type: "text_delta", text: task + "已提交。" });
    return { outputText: task + "已提交。", providerSessionId: req.providerSessionId, exitCode: 0, durationMs: 20 };
  };
  const { run } = await cmd({ type: "team.tasks.start", plan: {
    requestId: "delivery-check", worktreeId, title, goal: "优化并行任务的排队顺序和执行上限。", concurrency: 3,
    tasks: jobs.map((name, i) => ({ id: "dev-" + i, title: name, prompt: name, providerId: "mock",
      policy: "worktree_write", dependsOn: [] })),
  } });
  await until(() => snapshot().dispatches.find(d => d.id === run.id)?.tasks.every(t => t.state === "succeeded"),
    "Parallel development tasks did not finish", 50000);
  const branches = (await cmd({ type: "team.tasks.get", runId: run.id })).run.tasks.map(t => t.attempts.at(-1).branch);
  const heads = branches.map(b => main("rev-parse", b));
  fixtures.forEach((fixture, i) => fixture.seed(branches[i], heads[i], base));
  const otherPr = fixtures[1].create("fix(queue): " + jobs[1]);
  otherPr.number = 43;
  otherPr.statusCheckRollup = rollup(checkRun("容量测试", null, 45001));
  const desk = page.locator(".dv-desk");
  const panel = desk.locator(".dv-page");
  const label = name => desk.getByLabel(name, { exact: true });
  const act = name => button(name, desk).click();
  const branch = i => desk.locator(".dv-branch").filter({ hasText: branches[i] });
  const choose = async i => {
    await branch(i).click();
    await desk.locator(".dv-source").getByText(branches[i], { exact: true }).waitFor();
  };
  const checkSize = async () => {
    const issues = await desk.locator(".dv-layout,.dv-main,.dv-rail,.dv-page,.dv-branch,.dv-toolbar,.dv-tabs,.dv-row,.dv-hero,.dv-check,.dv-filters,.dv-form,.dv-connection,.dv-steps")
      .evaluateAll(nodes => nodes.filter(n => n.scrollWidth > n.clientWidth + 2).map(n => [n.className, n.scrollWidth, n.clientWidth]));
    assert.deepEqual(issues, []);
  };
  const capture = async (name, w = 1320, h = 850) => {
    await resize(w + 2, h); await resize(w, h);
    await page.mouse.move(3, 3);
    await checkSize();
    await shot("delivery-" + name);
  };
  const settled = async () => {
    await desk.locator(".dv-cover").waitFor({ state: "detached" });
    await desk.locator(".dv-toolbar .animate-spin").first().waitFor({ state: "detached" });
  };
  const submit = async name => {
    const next = github.writes.length + 1;
    await act(name);
    const text = "确认" + ({ "批准": "批准 PR", "重跑失败项": "重跑失败任务" }[name] ?? name);
    const dialog = page.getByRole("dialog", { name: text, exact: true });
    assert.ok((await dialog.innerText()).includes(heads[0]));
    if (name === "请求修改") {
      await dialog.getByText("行内批注 · src/queue.ts · 修改后 L4", { exact: true }).waitFor();
      await dialog.getByText("多个紧急任务同时到达时，需要固定入队顺序。", { exact: true }).waitFor();
      assert.ok(!(await dialog.innerText()).includes("jobs.find"));
    }
    await button(text, dialog).click();
    await until(() => github.writes.length === next, "Missing confirmed action " + name, 25000);
    await settled();
    await count(desk.getByRole("alert"), 0);
  };
  await resize(1320, 850);
  await button("任务分派", page.locator(".status-bar")).click();
  await item(title).first().click();
  const hub = page.locator(".dispatch-hub");
  await button("结果汇总", hub).click();
  await button("测试本批分支", hub).click();
  await count(desk.locator(".dv-branch"), 3);
  await choose(0);
  assert.equal(await label("测试命令").inputValue(), "npm run typecheck\nnpm run test");
  assert.equal(await label("PR 目标分支").inputValue(), "main");
  await act("批量测试");
  const batch = page.getByRole("dialog", { name: "确认批量测试" });
  await button("启动 3 组测试", batch).waitFor();
  await count(batch.getByRole("checkbox", { checked: true }), 3);
  assert.equal((await cmd({ type: "delivery.activity" })).length, 0);
  await capture("batch");
  await button("启动 3 组测试", batch).click();
  await batch.waitFor({ state: "detached" });
  await until(async () => {
    const tests = await cmd({ type: "delivery.activity" });
    return tests.length === 3 && tests.every(r => ["passed", "failed"].includes(r.phase));
  }, "Batch did not finish", 45000);
  await branch(1).getByText(/失败/).waitFor();
  await panel.getByText("通过 · 2 / 2", { exact: true }).waitFor();
  await settled();
  await panel.locator("summary").nth(1).click();
  await panel.getByText(/Tests  2 passed/).waitFor();
  await capture("tests");
  await choose(1);
  await panel.getByText(/capacity.test.ts/).waitFor();
  await capture("failed");
  await act("批量测试");
  await button("只选上次失败的独立分支 · 1", batch).click();
  await count(batch.getByRole("checkbox", { checked: true }), 1);
  assert.equal(await batch.getByLabel("测试 " + branches[1], { exact: true }).isChecked(), true);
  await button("取消", batch).click();
  await act("分析失败");
  const goal = await hub.getByLabel("共同目标", { exact: true }).inputValue();
  assert.ok(goal.includes(heads[1]) && goal.includes("第 2 步") && !goal.includes("capacity.test.ts"));
  await hub.getByText("3 个会话 · 全部只读 · 3 项模拟", { exact: true }).waitFor();
  await button("返回测试与 PR", hub).click();
  await choose(0);
  await act("PR 与评审");
  assert.equal(await label("PR 标题").inputValue(), "feat(queue): " + jobs[0]);
  assert.match(await label("PR 说明").inputValue(), /## 目标与范围/);
  assert.equal(fixtures.flatMap(f => f.calls).length, 0);
  await act("跟踪本批 PR");
  await branch(1).getByText(/CI 进行中/).waitFor();
  await branch(2).getByText("无 PR").waitFor();
  await label("按测试与 PR 状态筛选").selectOption("attention");
  await count(desk.locator(".dv-branch"), 1);
  await count(branch(1), 1);
  await label("按测试与 PR 状态筛选").selectOption("all");
  await button("刷新 GitHub", desk).waitFor();
  assert.equal(fixtures.flatMap(f => f.writes).length, 0);
  const description = (await label("PR 说明").inputValue())
    .replace("## 目标与范围", "## 目标与范围\n\n优先执行紧急任务，同优先级保持原有顺序。") +
    "\n\n如有回归可单独撤销本次变更。";
  await label("PR 说明").fill(description);
  assert.ok(description.includes("2 / 2 步") && !description.includes("queue.test.ts"));
  await choose(1);
  await panel.getByText(/限制同时执行的任务/).first().waitFor();
  await choose(0);
  assert.equal(await label("PR 说明").inputValue(), description);
  await capture("pr");
  await act("创建草稿 PR");
  await button("取消", page.getByRole("dialog", { name: "确认创建草稿 PR" })).click();
  assert.equal(github.writes.length, 0);
  await submit("创建草稿 PR");
  assert.equal(github.pr.bodyText, description);
  assert.equal(await label("评审结论").locator('option[value=APPROVE]').isDisabled(), true);
  await submit("转为正式评审");
  await act("合并验收");
  assert.equal(await button("合并 PR", desk).isDisabled(), true);
  await act("CI 检查");
  const checks = panel.locator(".dv-check");
  await count(checks, 4);
  assert.ok((await checks.first().innerText()).includes("Flow PR Windows"));
  await capture("ci");
  await button("查看步骤", checks.first()).click();
  await page.getByText("3. Windows 并行队列回归", { exact: true }).waitFor();
  await page.getByText(/src\/queue.test.ts · L34/).waitFor();
  await capture("steps");
  await button("返回检查").click();
  await act("失败 1");
  await count(checks, 1);
  await act("必需 3");
  await count(checks, 3);
  await act("全部 4");
  await capture("narrow", 780, 540);
  await act("查看分支与测试进度");
  const browser = page.getByRole("dialog", { name: "分支与测试进度", exact: true });
  await count(browser.locator(".dv-branch"), 3);
  await button("复制本批验证记录", browser).waitFor();
  await browser.getByLabel("筛选测试工作树").fill(jobs[1]);
  await count(browser.locator(".dv-branch"), 1);
  await shot("delivery-branches-narrow");
  await browser.locator(".dv-branch").click();
  await browser.waitFor({ state: "detached" });
  await desk.locator(".dv-compact").getByText(jobs[1]).waitFor();
  await act("查看分支与测试进度");
  await browser.locator(".dv-branch").filter({ hasText: jobs[0] }).click();
  await browser.waitFor({ state: "detached" });
  await desk.locator(".dv-compact").getByText(jobs[0]).waitFor();
  await resize(1320, 850);
  await submit("重跑失败项");
  await panel.getByText("进行中 1").waitFor();
  await act("分析 CI");
  const brief = await hub.getByLabel("共同目标", { exact: true }).inputValue();
  assert.ok(brief.includes(heads[0]) && brief.includes("/pull/42") && !brief.includes("如有回归可单独"));
  assert.equal(snapshot().dispatches.length, 1);
  const reads = github.calls.length;
  await button("返回测试与 PR", hub).click();
  await panel.getByText(/保留了上次的读取结果/).waitFor();
  assert.equal(github.calls.length, reads);
  await act("刷新 GitHub");
  await settled();
  await panel.getByText("进行中 1").waitFor();
  github.viewer = { login: "chen" };
  github.pr.viewerDidAuthor = false;
  github.green();
  github.discussion();
  await act("刷新 GitHub");
  await panel.getByText("通过 · 4 / 4", { exact: true }).waitFor();
  await act("PR 与评审");
  await panel.getByText(/是否仍按入队时间排序/).waitFor();
  await act("评审改动");
  const files = page.locator(".dv-files");
  await button("评审文件 src/queue.ts", files).click();
  await button("并排对照", files).click();
  await button("批注修改后第 4 行", files).waitFor();
  await capture("diff");
  const writeCount = github.writes.length;
  await button("批注修改后第 4 行", files).click();
  const noteEditor = page.getByRole("dialog", { name: "添加行内批注" });
  await noteEditor.getByLabel("行内批注正文").fill("需要固定入队顺序。");
  await capture("inline");
  await button("加入评审", noteEditor).click();
  await files.getByText("1 条待提交批注").waitFor();
  await button("批注修改后第 5 行", files).click();
  await button("引用至总评", noteEditor).click();
  assert.match(await label("PR 评审意见").inputValue(), /src\/queue.ts · 修改后 L5/);
  await label("行内批注 src/queue.ts · 修改后 L4").fill("多个紧急任务同时到达时，需要固定入队顺序。");
  assert.equal(github.writes.length, writeCount);
  assert.ok(!(await label("PR 评审意见").inputValue()).includes("jobs.find"));
  await label("评审结论").selectOption("REQUEST_CHANGES");
  await label("PR 评审意见").fill((await label("PR 评审意见").inputValue()) + "请补充同优先级的入队顺序回归用例，再核对 Windows 检查。");
  await button("请求修改", panel).scrollIntoViewIfNeeded();
  await capture("review");
  await submit("请求修改");
  assert.deepEqual(github.writes.at(-1).body.comments, [
    { path: "src/queue.ts", side: "RIGHT", line: 4, body: "多个紧急任务同时到达时，需要固定入队顺序。" },
  ]);
  await count(panel.getByText("移除批注"), 0);
  await act("合并验收");
  await panel.getByText("有评审要求修改").waitFor();
  assert.equal(await button("合并 PR", desk).isDisabled(), true);
  await act("PR 与评审");
  await label("评审结论").selectOption("APPROVE");
  await label("PR 评审意见").fill("已核对现有用例和 Windows 检查，批准当前版本。");
  await submit("批准");
  await act("合并验收");
  await panel.getByText("1 条讨论未解决").waitFor();
  assert.equal(await button("合并 PR", desk).isDisabled(), true);
  await act("PR 与评审");
  await act("回复");
  await label("讨论回复").fill("已验证同优先级任务的执行顺序。");
  await submit("回复讨论");
  await panel.getByText("已验证同优先级任务的执行顺序。").waitFor();
  await submit("解决讨论");
  await label("评审结论").selectOption("APPROVE");
  await label("PR 评审意见").fill("仅针对原目标版本的未提交建议");
  await act("合并验收");
  await panel.getByText("当前提交符合合并条件").waitFor();
  await capture("accept");
  await act("合并 PR");
  const confirm = page.getByRole("dialog", { name: "确认合并 PR" });
  await button("确认合并 PR", confirm).waitFor();
  // A target update while the confirmation is open must stop publication.
  const previous = github.writes.length;
  github.repo.targetRef.target.oid = github.pr.baseRefOid = "c".repeat(40);
  ctx.setExpectedConflict(true);
  await button("确认合并 PR", confirm).click();
  await desk.getByRole("alert").getByText(/变化/).waitFor();
  await settled();
  ctx.setExpectedConflict(false);
  assert.equal(github.writes.length, previous);
  await act("收起操作提示");
  await act("PR 与评审");
  await panel.getByText("旧版本评审草稿 · 1 份").click();
  await panel.getByText("仅针对原目标版本的未提交建议", { exact: true }).waitFor();
  assert.equal(await label("PR 评审意见").inputValue(), "");
  assert.equal(await label("评审结论").inputValue(), "COMMENT");
  await act("合并验收");
  await submit("合并 PR");
  await panel.getByText("合并后回归", { exact: true }).waitFor();
  await panel.getByText("进行中", { exact: true }).waitFor();
  assert.equal(github.writes.at(-1).body.sha, heads[0]);
  github.pr.mergeCommit.statusCheckRollup = rollup(checkRun("主分支回归", "SUCCESS", 91002));
  await act("刷新 GitHub");
  await until(async () => await panel.locator(".dv-check .dv-state[data-tone=good]").count() === 4, "Post-merge CI not reflected");
  await capture("merged");
  await capture("accept-narrow", 780, 540);
  await resize(1320, 850);
  await act("工作树与合并");
  await page.locator(".mi-desk").waitFor();
  await press("Escape");
  await page.locator(".mi-desk").waitFor({ state: "detached" });
  await press("Control+,");
  await button("外观").click();
  await page.getByRole("radio", { name: "浅色", exact: true }).check();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  await press("Escape");
  await page.locator(".settings-window").waitFor({ state: "detached" });
  await button("任务分派", page.locator(".status-bar")).click();
  await item(title).first().click();
  await button("结果汇总", hub).click();
  await button("测试本批分支", hub).click();
  await choose(0);
  await act("读取 GitHub");
  await settled();
  await act("合并验收");
  await panel.getByText("合并后回归", { exact: true }).waitFor();
  await capture("light");
  await capture("light-narrow", 780, 540);
  await press("Escape");
  await desk.waitFor({ state: "detached" });
  assert.equal(main("rev-parse", "main"), base);
  assert.deepEqual(branches.map(b => main("rev-parse", b)), heads);
  assert.equal(main("status", "--porcelain"), "");
  assert.equal(fixtures[1].writes.length + fixtures[2].writes.length, 0);
  console.log("[delivery-check] PASS 3 branches, local tests, review and CI, stale guard, merge and post-merge CI");
});
