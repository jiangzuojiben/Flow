// Run after npm run build. All real Git mutations below target the harness's
// temporary repository and the isolated worktrees made for its Mock tasks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

await withDesktopHarness({ failureName: "merge-failure" }, async ctx => {
  const { page, server, project, dir, resize, shot, button, item, until, count, snapshot, press } = ctx;
  page.setDefaultTimeout(15000);
  const cmd = server.executeCommand;
  const git = (cwd, ...args) => {
    assert.ok(!relative(dir, cwd).startsWith(".."));
    return execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8", stdio: "pipe" }).trim();
  };
  const main = (...args) => git(project, ...args);
  const src = "src/queue.ts";
  const read = () => readFileSync(join(project, src), "utf8");
  const initial = read();
  const version = main("rev-parse", "HEAD");
  const title = "导出队列 · 并行开发";
  const jobs = ["修复队列顺序", "支持紧急任务", "限制同时运行的任务"];
  await cmd({ type: "agents.update", change: { kind: "defaults", patch: { preferred: "mock", surface: "chat" } } });
  const { mainWorktree } = await cmd({ type: "project.import", name: "Flow", repoPath: project });
  const worktreeId = mainWorktree.id;
  const mock = server.sessions.adapters.get("mock");
  const original = mock.runTurn.bind(mock);
  const visits = [];
  mock.runTurn = async (req, emit, signal) => {
    const task = req.prompt.match(/你的任务 · (.+)/)?.[1];
    const index = jobs.indexOf(task);
    if (index < 0) return original(req, emit, signal);
    const work = req.cwd;
    assert.notEqual(work, project);
    assert.ok(!relative(dir, work).startsWith(".."));
    visits.push(work);
    const variants = [
      initial.replace("  const index = jobs.length - 1;\n  return jobs[index];", "  if (!jobs.length) return undefined;\n  return jobs[0];"),
      initial.replace("title: string", "title: string; urgent?: boolean").replace("  const index = jobs.length - 1;\n  return jobs[index];",
        "  const urgent = jobs.find(job => job.urgent);\n  return urgent ?? jobs.at(-1);"),
      initial.replace("working: boolean", "active: number, limit = 3").replace("return !working;", "return active >= 0 && active < limit;"),
    ];
    writeFileSync(join(work, src), variants[index]);
    if (index === 1) writeFileSync(join(work, "src", "priority.ts"), "export const priority = ['urgent', 'normal'] as const;\n");
    if (index === 2) writeFileSync(join(work, "src", "capacity.ts"), "export const maxConcurrent = 3;\n");
    if (index !== 0) {
      git(work, "add", "-A");
      git(work, "commit", "-m", task);
    }
    const outputText = task + "已完成，请核对 " + src + " 的边界条件。";
    emit({ type: "text_delta", text: outputText });
    return { outputText, providerSessionId: req.providerSessionId, exitCode: 0, durationMs: 20 };
  };
  const { run } = await cmd({ type: "team.tasks.start", plan: {
    requestId: "merge-check", worktreeId, title, goal: "优化排队顺序和并发限制，独立开发后逐项验收。", concurrency: 3,
    tasks: jobs.map((name, i) => ({ id: "agent-" + i, title: name, prompt: name, providerId: "mock",
      policy: "worktree_write", dependsOn: [] })),
  } });
  await until(() => snapshot().dispatches.find(d => d.id === run.id)?.tasks.every(t => t.state === "succeeded"),
    "Parallel tasks did not finish", 30000);
  assert.equal(new Set(visits).size, 3);
  const tasks = (await cmd({ type: "team.tasks.get", runId: run.id })).run.tasks.map(t => t.attempts.at(-1));
  const branches = tasks.map(t => t.branch);
  const branchesBefore = branches.map(b => main("rev-parse", b));
  const desk = page.locator(".mi-desk");
  const label = name => desk.getByLabel(name, { exact: true });
  const choose = async index => {
    await button("选择来源 " + branches[index], desk).click();
    await desk.locator(".mi-direction").getByText(branches[index], { exact: true }).waitFor();
  };
  const checkSize = async () => {
    const issues = await desk.locator(".mi-toolbar, .mi-body, .mi-main, .mi-head, .mi-footer, .mi-tabs, .mi-review-files, .mi-file-top, .mi-patch-tools, .mi-review-actions, .mi-tree, .mi-conflict-editor, .mi-result-head")
      .evaluateAll(nodes => nodes.filter(n => n.scrollWidth > n.clientWidth + 1).map(n => [n.className, n.scrollWidth, n.clientWidth]));
    assert.deepEqual(issues, []);
  };
  const capture = async (name, width = 1320, height = 850) => {
    await resize(width + 2, height);
    await resize(width, height);
    await page.mouse.move(3, 3);
    await checkSize();
    await shot("merge-" + name);
  };
  const open = async () => {
    await button("合并待处理", page.locator(".status-bar")).click();
    await desk.waitFor();
  };
  const close = async () => { await press("Escape"); await desk.waitFor({ state: "detached" }); };
  await page.emulateMedia({ colorScheme: "dark" });
  await resize(1320, 850);
  await button("任务分派", page.locator(".status-bar")).click();
  await item(title).first().click();
  const hub = page.locator(".dispatch-hub");
  await button("结果汇总", hub).click();
  await button("评审本批分支", hub).click();
  await count(desk.locator(".mi-tree"), 3);
  await choose(0);
  await desk.locator(".mi-code").getByText("  return jobs[0];", { exact: true }).waitFor();
  assert.equal(main("rev-parse", "HEAD"), version);
  await capture("local");
  await button("提交来源改动", desk).click();
  await button("暂存 " + src).click();
  await button("取消暂存 " + src).waitFor();
  await page.getByLabel("提交说明", { exact: true }).fill(jobs[0]);
  await button("提交到本地 (1)").click();
  await button("快进合并", desk).waitFor();
  await button("并排对照", desk).click();
  await desk.locator(".mi-code.split").waitFor();
  await capture("review");
  await desk.getByRole("button", { name: /批注修改后第/ }).first().click();
  await page.getByLabel("评审意见", { exact: true }).fill("确认空队列返回 undefined 并覆盖相应用例。");
  await button("保存批注").click();
  await button("批注 1", desk).click();
  await desk.getByText("确认空队列返回 undefined 并覆盖相应用例。", { exact: true }).waitFor();
  await capture("note");
  await button("标为已处理", desk).click();
  await button("批注 0", desk).waitFor();
  await button("来源变更 1", desk).click();
  await button("标为已阅", desk).click();
  await desk.getByText("已阅 1 / 1", { exact: true }).waitFor();
  await button("提交 1", desk).click();
  await desk.locator(".mi-commits button").first().click();
  await button("返回提交列表", desk).click();
  await button("合并结果 1", desk).click();
  await button("快进合并", desk).click();
  await button("确认快进").waitFor();
  await button("取消", page.getByRole("dialog", { name: "确认快进目标分支" })).click();
  assert.equal(main("rev-parse", "HEAD"), version);
  await button("快进合并", desk).click();
  await button("确认快进").click();
  await button("移除工作树并保留分支", desk).waitFor();
  const first = main("rev-parse", "HEAD");
  assert.equal(first, main("rev-parse", branches[0]));
  assert.match(read(), /return jobs\[0\]/);
  await capture("merged");

  // Two agents edited the same file. Only one really conflicts.
  await button("预检本批", desk).click();
  await desk.locator(".mi-batch-info").filter({ hasText: "可合并 1 · 冲突 1 · 受阻 0" }).waitFor({ timeout: 30000 });
  await choose(2);
  await desk.locator(".mi-meta").getByText("可自动合并", { exact: true }).waitFor();
  await desk.getByText("1 个共同修改", { exact: true }).waitFor();
  await button("合并结果 2", desk).click();
  await button("评审文件 " + src, desk).click();
  await desk.locator(".mi-code").getByText(/return active >= 0/).waitFor();
  await capture("result");
  await choose(1);
  await button("合并并处理冲突", desk).waitFor();
  await button("评审文件 " + src, desk).click();
  await desk.locator(".mi-code").getByText(/const urgent/).waitFor();
  await capture("preflight");
  await capture("narrow", 780, 540);
  await resize(1320, 850);
  await button("合并并处理冲突", desk).click();
  await button("开始合并").click();
  await button("保留当前", desk).waitFor();
  assert.equal(main("rev-parse", "HEAD"), first);
  assert.equal(main("rev-parse", "MERGE_HEAD"), branchesBefore[1]);
  await capture("conflict");
  await capture("conflict-small", 780, 540);
  await resize(1320, 850);
  await button("采用传入", desk).click();
  await button("刷新工作树", desk).click();
  await button("继续编辑").click();
  assert.match(await label("编辑合并结果").inputValue(), /urgent \?\?/);
  await button("撤销选择", desk).click();
  await button("保留两者", desk).click();
  assert.match(await label("编辑合并结果").inputValue(), /return jobs\[0\];[\s\S]+const urgent/);
  await button("撤销选择", desk).click();
  await button("选择来源 " + branches[0], desk).waitFor({ state: "detached" });
  await button("中止合并", desk).click();
  await button("确认中止").click();
  await button("合并并处理冲突", desk).waitFor();
  assert.equal(main("status", "--porcelain"), "");
  assert.equal(main("rev-parse", "HEAD"), first);
  await button("合并并处理冲突", desk).click();
  await button("开始合并").click();
  await button("采用传入", desk).waitFor();
  await close();
  await button("合并待处理", page.locator(".status-bar")).waitFor();
  await press("Control+,");
  await button("外观").click();
  await page.getByRole("radio", { name: "浅色", exact: true }).check();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  await press("Escape");
  await page.locator(".settings-window").waitFor({ state: "detached" });
  await open();
  await button("分析冲突", desk).click();
  await desk.waitFor({ state: "detached" });
  const conflictBrief = await hub.getByLabel("共同目标", { exact: true }).inputValue();
  assert.ok(conflictBrief.includes(src) && conflictBrief.includes(first) && conflictBrief.includes(branchesBefore[1]));
  // An unresolved merge must allow read-only analysis. Exercise both reviewers
  // and the dependent summary without changing HEAD, any index stage or the file.
  const mergeSnapshot = () => [main("rev-parse", "HEAD", "MERGE_HEAD"), main("ls-files", "--stage", "-z"),
    main("status", "--porcelain", "-z"), read()];
  const beforeAnalysis = mergeSnapshot();
  assert.equal(snapshot().dispatches.length, 1);
  await hub.getByText("3 个会话 · 全部只读 · 3 项模拟", { exact: true }).waitFor();
  await button("预览分派", hub).click();
  await button("确认启动 3 项", page.getByRole("dialog", { name: "确认分派" })).click();
  const analysis = () => snapshot().dispatches.find(d => d.id !== run.id);
  await until(() => analysis()?.tasks.every(t => t.state === "succeeded"), "Conflict analysis did not finish", 30000);
  const reviewed = (await cmd({ type: "team.tasks.get", runId: analysis().id })).run;
  assert.equal(reviewed.tasks.length, 3);
  assert.ok(reviewed.tasks.every(t => t.policy === "plan_readonly" && t.attempts[0].worktreeId === worktreeId));
  assert.match(reviewed.tasks[2].attempts[0].output, /已接收 2 项前置结果/);
  assert.deepEqual(mergeSnapshot(), beforeAnalysis);
  await open();
  await button("采用传入", desk).click();
  const chosen = await label("编辑合并结果").inputValue();
  await label("编辑合并结果").fill(chosen.replace("jobs.at(-1)", "jobs[0]"));
  await capture("resolution");
  await button("保存并暂存", desk).click();
  await button("已暂存文件 " + src, desk).click();
  await desk.locator(".mi-code").getByText(/return urgent/).waitFor();
  assert.equal(main("diff", "--name-only", "--diff-filter=U"), "");
  assert.match(read(), /return urgent \?\? jobs\[0\];/);
  await label("合并说明").fill("合并紧急任务调度，保留普通任务的先进先出顺序");
  await capture("staged");
  await button("完成合并", desk).click();
  await button("创建合并提交").click();
  await button("移除工作树并保留分支", desk).waitFor();
  assert.equal(main("show", "-s", "--format=%P"), first + " " + branchesBefore[1]);
  const mergedHead = main("rev-parse", "HEAD");
  await button("验证合并结果", desk).click();
  const delivery = page.locator(".dv-desk");
  await delivery.getByText("目标 · " + mergedHead.slice(0, 8), { exact: true }).waitFor();
  await count(button("读取 GitHub", delivery), 0);
  await delivery.getByLabel("测试命令", { exact: true }).fill("git show --check --format= HEAD");
  await button("运行测试", delivery).click();
  await button("确认执行").click();
  await delivery.getByText("通过 · 1 / 1", { exact: true }).waitFor({ timeout: 30000 });
  await button("合并验收", delivery).click();
  await delivery.getByText("仅检查了 Git 空白错误，尚未运行项目测试", { exact: true }).waitFor();
  await button("查看测试", delivery).click();
  await button("编辑方案", delivery).click();
  const testJob = 'node -e "const {nextJob} = require(\'./src/queue.ts\'); const a = { id: 1 }, b = { id: 2, urgent: true }; require(\'node:assert\').strictEqual(nextJob([a,b]), b)"';
  await delivery.getByLabel("测试命令", { exact: true }).fill(testJob);
  await button("运行测试", delivery).click();
  await button("确认执行").click();
  await delivery.locator("summary").getByText(testJob, { exact: true }).waitFor();
  await delivery.getByText("通过 · 1 / 1", { exact: true }).waitFor({ timeout: 30000 });
  await button("合并验收", delivery).click();
  await delivery.getByText("本地合并结果已通过测试", { exact: true }).waitFor();
  assert.equal((await cmd({ type: "delivery.tests", worktreeId }))[0].head, mergedHead);
  await shot("delivery-local-merge");
  await button("返回合并", delivery).click();
  await button("验证合并结果", desk).getByText("目标测试通过").waitFor().catch(async () => {
    assert.match(await button("验证合并结果", desk).innerText(), /目标测试通过/);
  });
  await button("移除工作树并保留分支", desk).click();
  await button("移除工作树").click();
  await desk.getByText("工作树已移除，本地分支已保留", { exact: true }).waitFor();
  await button("选择来源 " + branches[1], desk).waitFor();
  assert.equal(main("rev-parse", branches[1]), branchesBefore[1]);
  assert.equal(snapshot().worktrees.some(w => w.id === tasks[1].worktreeId), false);
  await button("检出到工作树", desk).waitFor();
  await capture("retained");
  await button("检出到工作树", desk).click();
  await button("检出分支").click();
  await desk.getByText("已将本地分支检出到新的独立工作树", { exact: true }).waitFor();
  await button("移除工作树并保留分支", desk).waitFor();
  const newTree = snapshot().worktrees.find(w => w.branch === branches[1]);
  assert.ok(newTree && newTree.id !== tasks[1].worktreeId);
  assert.equal(git(newTree.path, "rev-parse", "HEAD"), branchesBefore[1]);
  await choose(2);
  await button("智能体评审", desk).click();
  await hub.getByLabel("共同目标", { exact: true }).waitFor();
  const goal = await hub.getByLabel("共同目标", { exact: true }).inputValue();
  assert.ok(goal.includes(branchesBefore[2]) && goal.includes(main("rev-parse", "HEAD")));
  assert.equal(visits.length, 3);
  await button("返回合并", hub).click();
  await button("新建工作树", desk).click();
  await page.getByPlaceholder("工作区名称").fill("回归测试");
  await button("创建工作区").click();
  await desk.getByText("回归测试", { exact: true }).first().waitFor();
  const child = snapshot().worktrees.find(w => w.name === "回归测试");
  assert.equal(child.parentWorktreeId, worktreeId);
  assert.equal(child.baseCommit, main("rev-parse", "HEAD"));
  await close();
  assert.equal(main("status", "--porcelain"), "");
  assert.ok(!existsSync(join(project, "src/capacity.ts")));
  console.log("Verified parallel worktrees, branch review, staging, merge preflight, abort, read-only conflict analysis, resolution, merge parents, cleanup and review draft.");
});
