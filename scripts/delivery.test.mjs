import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as pause } from "node:timers/promises";
import { acceptance, currentTest, testActive } from "@flow/shared";
import { createFlowServer } from "../apps/server/src/server.ts";
import { publishBranch } from "../apps/server/src/delivery/publish.ts";
import { mockGithub } from "./delivery-github.mjs";

let root, server;
afterEach(async () => {
  await server?.close();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 6 });
  root = server = undefined;
});
async function setup() {
  root = mkdtempSync(join(tmpdir(), "flow-delivery-"));
  const fixture = mockGithub();
  const options = { port: 0, dataDir: join(root, "db"), githubApi: fixture.api };
  const path = join(root, "演示 项目");
  const gitAt = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", windowsHide: true }).trim();
  gitAt(root, "init", "-b", "main", path);
  const git = (...args) => gitAt(path, ...args);
  git("config", "user.name", "Flow"); git("config", "user.email", "flow@test.example");
  git("config", "commit.gpgSign", "false");
  const write = (file, text) => writeFileSync(join(path, file), text);
  write("package.json", JSON.stringify({ scripts: { test: "node test.cjs", deploy: "exit 1" } }));
  write("test.cjs", "console.log('queue ok');");
  git("add", "."); git("commit", "-m", "Start");
  const base = git("rev-parse", "HEAD");
  git("checkout", "-b", "quality/queue");
  write("feature", "new");
  git("add", "."); git("commit", "-m", "feat(queue): support priority");
  const head = git("rev-parse", "HEAD");
  git("remote", "add", "origin", "https://github.com/flow-demo/queue.git");
  fixture.seed("quality/queue", head, base);
  server = await createFlowServer(options);
  const { mainWorktree: wt, project } = await server.executeCommand({ type: "project.import", repoPath: path });
  const call = (op, args = {}) => server.executeCommand({ type: "delivery." + op, worktreeId: wt.id, ...args });
  const context = await call("context");
  const common = { revision: context.revision, base: "main" };
  const start = (commands, worktreeId = wt.id, revision = context.revision) =>
    call("start", { worktreeId, revision, plan: { commands, minutes: 1 } });
  const done = async (id = wt.id) => {
    await expect.poll(async () => !testActive((await call("tests", { worktreeId: id }))[0]?.phase), { timeout: 25000 }).toBe(true);
    return (await call("tests", { worktreeId: id }))[0];
  };
  const view = () => call("github", common);
  const submit = (gh, action) => call("publish", { ...common, githubRevision: gh.revision, action });
  return { fixture, options, git, write, path, base, head, wt, project, call, context, start, done, view, submit };
}
const merge = { kind: "merge", method: "squash", acceptWarnings: true };

describe("test and delivery desk", () => {
  it("detects safe script names without executing, captures output, stops on failure and restores history", async () => {
    const { fixture, start, done, context, call, options } = await setup();
    expect(fixture.calls).toEqual([]);
    expect(context.repo).toBe("flow-demo/queue");
    expect(context.suggestions.map(i => i.command)).toEqual(["npm run test", "git show --check --format= HEAD"]);
    await expect(start([])).rejects.toThrow(/测试命令/);
    await expect(start(["a\nb"])).rejects.toThrow(/测试命令/);
    await start(["node test.cjs", 'node -e "console.error(123); process.exit(7)"', "echo forbidden"]);
    const failed = await done();
    expect(failed).toMatchObject({ phase: "failed", passed: 1, total: 3 });
    expect(failed.steps[0].stdout).toContain("queue ok");
    expect(failed.steps[1]).toMatchObject({ phase: "failed", exitCode: 7 });
    expect(failed.steps[2].phase).toBe("skipped");
    await start(["node test.cjs"]);
    const passed = await done();
    expect(passed.phase).toBe("passed");
    expect(currentTest(context.tree, passed)).toBe(true);
    expect((await call("activity"))[0]).not.toHaveProperty("steps");
    await server.close();
    server = await createFlowServer(options);
    expect(await call("tests")).toEqual([passed, failed]);
    expect(fixture.calls).toEqual([]);
  }, 60000);

  it("marks a whitespace-only plan as limited and keeps credentials out of saved stdout and stderr", async () => {
    const { start, done, call, context } = await setup();
    await start(["git show --check --format= HEAD"]);
    const check = await done();
    expect(check).toMatchObject({ phase: "passed", whitespaceOnly: true });
    expect(acceptance(context.tree, check)[1].state).toBe("warn");
    expect((await call("activity"))[0].whitespaceOnly).toBe(true);
    await start(['node -e "console.log(\'x\'.repeat(15000) + \' token=\' + \'sensitive\'); console.error(\'https://name:secret@example.org\'); console.error(\'Authorization: Bearer test_value\'); console.error(\'Proxy-Authorization: Basic test_value\'); console.error(JSON.stringify({Authorization: \'Bearer test_value\'}))"']);
    const full = await done();
    expect(full.whitespaceOnly).toBe(false);
    expect(full.steps[0].stdout).toHaveLength(10000);
    expect(full.steps[0].stdout).toContain("token=…");
    expect(full.steps[0].stderr).toContain("https://…@example.org");
    expect(full.steps[0].stdout).not.toContain("sensitive");
    expect(full.steps[0].stderr).not.toContain("name:secret");
    expect(full.steps[0].stderr).not.toContain("test_value");
    expect(full.steps[0].stderr).toContain("Authorization: …");
    expect((await call("tests"))[0].steps[0].stderr).not.toContain("test_value");
  }, 60000);

  it("holds a checkout until cancellation and rejects stale inputs, hidden edits and test-created changes", async () => {
    const { start, done, call, wt, write, git, context } = await setup();
    const run = await start(['node -e "console.log(99); setInterval(()=>{},1000)"']);
    await expect(start(["echo not-started"])).rejects.toThrow(/测试|任务/);
    await expect(server.executeCommand({ type: "worktree.switchBranch", worktreeId: wt.id, branch: "main" })).rejects.toThrow(/测试/);
    await expect.poll(async () => (await call("tests"))[0]?.steps[0].stdout, { timeout: 15000 }).toContain("99");
    await expect(call("stop", { runId: "wrong" })).rejects.toThrow(/已结束/);
    await call("stop", { runId: run.id });
    expect((await done()).phase).toBe("cancelled");
    await start(['node -e "require(\'node:fs\').writeFileSync(\'created\',\'a\')"', "echo skipped"]);
    const stale = await done();
    expect(stale.phase).toBe("stale");
    expect(stale.steps[1].phase).toBe("skipped");
    await expect(start(["echo old"])).rejects.toThrow(/已变化/);
    const dirty = await call("context");
    await start(["node test.cjs"], wt.id, dirty.revision);
    const local = await done();
    expect(local.dirty).toBe(true);
    expect(currentTest(context.tree, local)).toBe(false);
    git("update-index", "--assume-unchanged", "feature");
    write("feature", "hidden");
    expect((await call("context")).tree.error).toMatch(/隐藏/);
  }, 60000);

  it("runs independent worktrees concurrently, cancels queued jobs, and cleans up on shutdown", async () => {
    const { start, call, project, options } = await setup();
    const contexts = [await call("context")];
    for (let i = 1; i < 4; i++) {
      const { worktree } = await server.executeCommand({ type: "worktree.create", projectId: project.id, name: "worker " + i });
      contexts.push(await call("context", { worktreeId: worktree.id }));
    }
    const runs = await Promise.all(contexts.map(c => start(['node -e "setInterval(()=>{},1000)"'], c.tree.worktreeId, c.revision)));
    await expect.poll(async () => (await call("activity")).filter(r => r.phase === "running").length,
      { timeout: 20000 }).toBe(3);
    const queued = (await call("activity")).find(r => r.phase === "queued");
    expect(queued).toBeDefined();
    expect((await call("stop", { worktreeId: queued.worktreeId, runId: queued.id })).phase).toBe("cancelled");
    await server.close();
    server = await createFlowServer(options);
    expect((await call("activity")).filter(r => r.phase === "cancelled")).toHaveLength(runs.length);
    await pause(50);
  }, 60000);

  it("keeps a pending workflow approval intact while verification has the checkout", async () => {
    const { project, wt, call, start, done } = await setup();
    const cmd = server.executeCommand;
    const { workflow } = await cmd({ type: "workflow.save", projectId: project.id, kind: "json_dag", name: "确认后运行",
      nodes: [
        { id: "ask", title: "运行？", kind: "decision_gate", config: { choices: ["yes", "no"] }, dependsOn: [] },
        { id: "write", title: "执行", kind: "shell_verify", config: { command: "node test.cjs" }, dependsOn: ["ask"] },
      ] });
    const { run } = await cmd({ type: "workflow.run.start", worktreeId: wt.id, workflowId: workflow.id, expectedVersion: workflow.version });
    const state = () => server.store.getWorkflowRun(run.id);
    await expect.poll(() => state().status, { timeout: 10000 }).toBe("waiting_gate");
    const gateId = state().nodes[0].gateId;
    const resolve = () => cmd({ type: "gate.resolve", gateId, optionId: "yes" });
    // Saving the workflow writes its definition into the fixture checkout.
    const current = await call("context");
    const verification = await start(['node -e "setInterval(()=>{},1000)"'], wt.id, current.revision);
    await expect(cmd({ type: "workflow.seedTemplates", projectId: project.id })).rejects.toThrow(/测试/);
    await expect(resolve()).rejects.toThrow(/测试/);
    expect(server.store.getSnapshot().decisionGates.find(g => g.id === gateId).status).toBe("needs_you");
    expect(state().status).toBe("waiting_gate");
    await call("stop", { runId: verification.id });
    expect((await done()).phase).toBe("cancelled");
    await resolve();
    await expect.poll(() => state().status, { timeout: 15000 }).toBe("completed");
  }, 50000);

  it("creates a draft once, makes it ready, pins a public comment to the reviewed SHA and rejects self approval", async () => {
    const { fixture, head, view, submit } = await setup();
    fixture.others = [{ ...fixture.create(), number: 99, isCrossRepository: true, headRepository: { nameWithOwner: "fork/queue" } }];
    fixture.pr = undefined;
    const before = await view();
    expect(before.pr).toBeUndefined();
    const create = { kind: "create", draft: true, title: "feat: update", body: "Manually checked" };
    expect((await submit(before, create)).number).toBe(42);
    await expect(submit(before, create)).rejects.toThrow(/状态/);
    const pending = await view();
    expect(pending.pr.draft).toBe(true);
    await submit(pending, { kind: "ready" });
    const pr = await view();
    await expect(submit(pr, { kind: "review", verdict: "APPROVE", body: "" })).rejects.toThrow(/自己的/);
    await submit(pr, { kind: "review", verdict: "COMMENT", body: "review" });
    expect(fixture.writes).toHaveLength(3);
    expect(fixture.writes[2].body).toEqual({ commit_id: head, event: "COMMENT", body: "review" });
  }, 60000);

  it("sends only validated changed lines as one review, excluding local excerpts", async () => {
    const { fixture, head, view, submit } = await setup();
    fixture.create();
    const pr = await view();
    const comment = { path: "feature", side: "after", line: 1, body: " 请补充测试。 ", excerpt: "must stay local" };
    const review = comments => submit(pr, { kind: "review", verdict: "COMMENT", body: "总评", comments });
    await expect(review([comment, comment])).rejects.toThrow(/重复/);
    await expect(review([{ ...comment, path: "test.cjs" }])).rejects.toThrow(/批注文件/);
    await expect(review([{ ...comment, side: "before" }])).rejects.toThrow(/批注行/);
    await expect(review([{ ...comment, line: 2 }])).rejects.toThrow(/批注行/);
    await expect(review([{ ...comment, body: " " }])).rejects.toThrow(/批注/);
    expect(fixture.writes).toHaveLength(0);
    await review([comment]);
    expect(fixture.writes).toHaveLength(1);
    expect(fixture.writes[0].body).toEqual({ commit_id: head, event: "COMMENT", body: "总评",
      comments: [{ path: "feature", side: "RIGHT", line: 1, body: "请补充测试。" }] });
  }, 60000);

  it("checks CI, approvals, discussion resolution and staleness at merge, including post-merge CI", async () => {
    const { fixture, context, submit, view, head, git, start, done } = await setup();
    fixture.create(); fixture.discussion();
    const failed = await view();
    expect(failed.pr.ci.checks[0]).toMatchObject({ phase: "failed", runId: "41002", required: true });
    await expect(submit(failed, merge)).rejects.toThrow(/评审|CI/);
    await expect(submit(failed, { kind: "rerun", runId: "41001" })).rejects.toThrow(/失败任务/);
    await submit(failed, { kind: "rerun", runId: "41002" });
    expect((await view()).pr.ci.phase).toBe("pending");
    fixture.green();
    await submit(await view(), { kind: "review", verdict: "APPROVE", body: "" });
    const unresolved = await view();
    expect(unresolved.pr.threads[0].line).toBe(4);
    await expect(submit(unresolved, merge)).rejects.toThrow(/讨论/);
    fixture.pr.reviewThreads.nodes[0].isResolved = true;
    await expect(submit(await view(), { ...merge, acceptWarnings: false })).rejects.toThrow(/待核对/);
    await start(["node test.cjs"]); const passed = await done();
    const ready = await view();
    expect(acceptance(context.tree, passed, ready).every(l => l.state === "ok")).toBe(true);
    fixture.pr.headRefOid = "b".repeat(40);
    await expect(submit(ready, merge)).rejects.toThrow(/状态/);
    fixture.pr.headRefOid = head;
    expect((await submit(ready, { ...merge, acceptWarnings: false })).commit).toBe("d".repeat(40));
    const after = await view();
    expect(after.pr.mergedCi.phase).toBe("pending");
    expect(after.pr.state).toBe("MERGED");
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(fixture.writes).toHaveLength(3);
  }, 85000);

  it("refuses a changed origin and never publishes on read failure or a stale test report", async () => {
    const { fixture, view, submit, start, done, git, call } = await setup();
    fixture.create(); fixture.green();
    const old = await view();
    await start(['node -e "process.exit(2)"']); await done();
    await expect(submit(old, merge)).rejects.toThrow(/测试记录/);
    await expect(submit(await view(), merge)).rejects.toThrow(/自动化测试/);
    git("remote", "set-url", "origin", "https://token@example.invalid/org/project");
    await expect(submit(old, merge)).rejects.toThrow(/已变化/);
    const local = await call("context");
    expect(local.repo).toBeUndefined();
    expect(JSON.stringify(local)).not.toContain("token@");
    expect(fixture.writes).toEqual([]);
  }, 60000);

  it("reads only the selected PR's check and rejects unauthorized, stale or unrelated discussions", async () => {
    const { fixture, view, submit, call, head, context } = await setup();
    fixture.create(); fixture.discussion();
    const check = checkId => call("check", { base: "main", head, pr: 42, checkId, revision: context.revision });
    await expect(check("other-id")).rejects.toThrow(/当前 PR/);
    expect(fixture.calls.filter(c => c.body.query.includes("query FlowCheck"))).toHaveLength(0);
    const details = await check("check-41002");
    expect(details.steps.map(s => s.phase)).toEqual(["passed", "passed", "failed", "skipped"]);
    expect(details.annotations[0]).toMatchObject({ path: "src/queue.test.ts", line: 34 });
    const thread = fixture.pr.reviewThreads.nodes[0];
    const action = { kind: "resolve", threadId: thread.id };
    const old = await view();
    await expect(submit(old, { ...action, threadId: "foreign" })).rejects.toThrow(/当前 PR/);
    thread.viewerCanResolve = false;
    await expect(submit(old, action)).rejects.toThrow(/已变化/);
    await expect(submit(await view(), action)).rejects.toThrow(/无法解决/);
    thread.viewerCanResolve = true;
    const reply = { kind: "reply", threadId: thread.id, body: "Resolved by adding a regression case" };
    await submit(await view(), reply);
    expect((await view()).pr.threads[0].body).toBe(reply.body);
    await submit(await view(), action);
    expect((await view()).pr.threads).toHaveLength(0);
    expect(fixture.writes).toHaveLength(2);
  }, 80000);

  it("blocks archived, ambiguous, rewritten and alternate push targets without disclosing origin credentials", async () => {
    const { fixture, view, submit, call, git } = await setup();
    fixture.repo.isArchived = true;
    const readOnly = await view();
    expect(readOnly).toMatchObject({ readOnly: true, canPush: false, methods: [] });
    await expect(submit(readOnly, { kind: "create", title: "feat: test", body: "", draft: true })).rejects.toThrow(/归档/);
    git("config", "remote.origin.pushurl", "https://other.invalid/other.git");
    expect((await call("context")).pushable).toBe(false);
    git("config", "--unset", "remote.origin.pushurl");
    git("config", "url.https://other.invalid/.insteadOf", "https://github.com/");
    const rewritten = await call("context");
    expect(rewritten.repo).toBeUndefined();
    expect(rewritten.pushable).toBe(false);
    git("config", "--add", "remote.origin.url", "https://secret@github.com/foo/bar.git");
    const multiple = await call("context");
    expect(multiple.repo).toBeUndefined();
    expect(JSON.stringify(multiple)).not.toContain("secret@");
    expect(fixture.writes).toHaveLength(0);
  }, 60000);

  it("pushes only one exact branch to a disposable bare repository, never a forced update or tags", async () => {
    const { wt, git, base, head, path } = await setup();
    const bare = join(root, "remote.git");
    git("init", "--bare", bare);
    git("remote", "set-url", "origin", bare);
    git("tag", "v1.0");
    await publishBranch(wt, head, wt.branch);
    expect(git("ls-remote", "origin")).toBe(head + "\trefs/heads/" + wt.branch);
    await expect(publishBranch(wt, base, wt.branch)).rejects.toThrow(/推送/);
    expect(git("ls-remote", "origin")).toBe(head + "\trefs/heads/" + wt.branch);
    expect(readFileSync(join(path, "feature"), "utf8")).toBe("new");
  });
});
