import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dispatchReport, normalizeDispatch, type DispatchControl, type DispatchPlan, type DispatchTaskSpec, type TaskDispatch,
} from "@flow/shared";
import { MockAgentAdapter } from "../adapters/cliAdapters.js";
import type { AgentTurnRequest } from "../adapters/types.js";
import { runGit } from "../git/runGit.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { DispatchRepository } from "./dispatchRepository.js";

let runtime: FlowServerHandle | undefined;
let root: string | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  vi.restoreAllMocks();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 6 });
  root = undefined;
});

function task(id: string, dependsOn: string[] = [], write = false): DispatchTaskSpec {
  return { id, title: id, prompt: "范围-" + id, providerId: "mock", dependsOn,
    policy: write ? "worktree_write" : "plan_readonly" };
}

function makePlan(tasks: DispatchTaskSpec[], worktreeId = "source", concurrency = 2): DispatchPlan {
  return { requestId: randomUUID(), worktreeId, title: "接口改造", goal: "完成迁移并核对边界", concurrency, tasks };
}

type Call = { label: string; req: AgentTurnRequest; signal: AbortSignal; finish: (answer?: string) => void; fail: () => void };

async function setup(git = false) {
  root = mkdtempSync(join(tmpdir(), "flow-dispatch-"));
  const project = join(root, "project");
  const dataDir = join(root, "server");
  mkdirSync(project);
  if (git) {
    await runGit(project, ["init", "-b", "main"]);
    writeFileSync(join(project, "base.txt"), "BASE\n");
    await runGit(project, ["add", "."]);
    await runGit(project, ["-c", "user.name=Flow", "-c", "user.email=flow@example.com", "commit", "-m", "initial"]);
  }
  const server = runtime = await createFlowServer({ dataDir, port: 0 });
  const cmd = server.executeCommand;
  const { mainWorktree } = await cmd({ type: "project.import", repoPath: project });
  const calls: Call[] = [];
  vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation(async (req, onEvent, signal) => {
    const label = req.prompt.match(/你的任务 · (.+)/)?.[1] ?? "followup";
    const outputText = await new Promise<string>((resolve, reject) => {
      const fail = () => reject(new Error("failure-" + label));
      calls.push({ label, req, signal, finish: (answer = "answer-" + label) => resolve(answer), fail });
      signal.addEventListener("abort", fail, { once: true });
      if (signal.aborted) fail();
    });
    onEvent({ type: "text_delta", text: outputText });
    return { outputText, providerSessionId: req.providerSessionId, exitCode: 0, durationMs: 5 };
  });
  const plan = (tasks: DispatchTaskSpec[], concurrency = 2) => makePlan(tasks, mainWorktree.id, concurrency);
  const launch = (value: DispatchPlan) => cmd({ type: "team.tasks.start", plan: value }).then(r => r.run);
  const get = (id: string) => cmd({ type: "team.tasks.get", runId: id }).then(r => r.run);
  const wait = (id: string, check: (run: TaskDispatch) => boolean) => vi.waitFor(async () => {
    const run = await get(id);
    expect(check(run), JSON.stringify(run.tasks.map(t => [t.title, t.state, t.attempts.at(-1)?.error]))).toBe(true);
    return run;
  }, { timeout: 8000, interval: 25 });
  const call = (label: string, index = 0) => vi.waitFor(() => {
    const found = calls.filter(c => c.label === label)[index];
    expect(found, calls.map(c => c.label).join(", ")).toBeDefined();
    return found;
  }, { timeout: 8000, interval: 25 });
  const control = (command: DispatchControl) => cmd({ type: "team.tasks.control", command }).then(r => r.run);
  return { server, mainWorktree, project, dataDir, calls, call, cmd, plan, launch, get, wait, control };
}

describe("parallel task dispatch", () => {
  it("rejects malformed DAGs, elevated permissions and invalid agents before any side effect", async () => {
    const { plan, launch, server } = await setup();
    for (const tasks of [
      [task("a", ["b"]), task("b", ["a"])], [task("a", ["missing"])], [task("a"), task("a")],
      [task("a", ["a"])], [task("a"), task("b", ["a", "a"])], [], Array.from({ length: 13 }, (_, n) => task(String(n))),
      [{ ...task("a"), policy: "full-access" }], [{ ...task("a"), providerId: "toString" }],
      [{ ...task("a"), model: "-bad" }], [{ ...task("a"), botId: "bot-implementer" }],
      [{ ...task("a"), botId: "missing" }], [task("writer", [], true)],
    ]) await expect(launch(plan(tasks as DispatchTaskSpec[]))).rejects.toThrow();
    for (const concurrency of [0, 1.1, 5, NaN]) expect(() => normalizeDispatch(plan([task("a")], concurrency))).toThrow();
    expect(server.store.getSnapshot().dispatches).toBeUndefined();
    expect(server.store.getSnapshot().agentSessions).toHaveLength(0);
  });

  it("fills a freed slot immediately, pauses only new launches and passes direct upstream results only", async () => {
    const { plan, launch, server, call, calls, wait, control } = await setup();
    const { id } = await launch(plan([task("slow"), { ...task("fast"), botId: "bot-qa", model: "offline" },
      task("child", ["fast"]), task("final", ["slow", "child"])]));
    const slow = await call("slow"), fast = await call("fast");
    expect(calls).toHaveLength(2);
    expect(fast.req.model).toBe("offline");
    expect(fast.req.systemPrompt).toContain("边界回归");
    fast.finish("证据A");
    const child = await call("child");
    expect(child.req.prompt).toContain("证据A");
    expect(slow.signal.aborted).toBe(false);
    expect(JSON.stringify(server.store.getSnapshot().dispatches)).not.toContain("证据A");
    await control({ action: "pause", runId: id, version: 0 });
    slow.finish();
    child.finish();
    await wait(id, r => r.state === "paused" && r.tasks.filter(t => t.state === "succeeded").length === 3);
    expect(calls).toHaveLength(3);
    await expect(control({ action: "cancel", runId: id, version: 0 })).rejects.toThrow(/变化/);
    await control({ action: "resume", runId: id, version: 1 });
    const final = await call("final");
    expect(final.req.prompt).toContain("answer-child");
    expect(final.req.prompt).toContain("answer-slow");
    expect(final.req.prompt).not.toContain("证据A");
    final.finish();
    const done = await wait(id, r => r.state === "completed");
    expect(dispatchReport(done)).toContain("完成 4/4");
    expect(dispatchReport(done)).toContain("answer-final");
    expect(new Set(calls.map(c => c.req.sessionId)).size).toBe(4);
  });

  it("blocks only descendants, keeps completed siblings and retries without double submission", async () => {
    const { plan, launch, call, calls, wait, control, get, cmd, mainWorktree } = await setup();
    const input = plan([task("a"), task("b", ["a"]), task("c", ["b"]), task("d")]);
    const [run, replay] = await Promise.all([launch(input), launch(input)]);
    expect(run.id).toEqual(replay.id);
    await expect(launch({ ...input, goal: "changed" })).rejects.toThrow(/提交/);
    (await call("a")).fail();
    (await call("d")).finish();
    const failed = await wait(run.id, r => r.state === "failed");
    expect(failed.tasks.map(t => t.state)).toEqual(["failed", "blocked", "blocked", "succeeded"]);
    expect(dispatchReport(failed)).toContain("failure-a");
    const attemptId = failed.tasks[0].attempts[0].id;
    await control({ action: "retry", taskId: "a", attemptId, runId: run.id, version: 0 });
    const a = await call("a", 1);
    await expect(control({ action: "stop", taskId: "a", attemptId, runId: run.id, version: 1 })).rejects.toThrow(/更新/);
    a.finish();
    (await call("b")).finish();
    (await call("c")).finish("x".repeat(4000));
    await wait(run.id, r => r.state === "completed");
    expect((await launch(input)).state).toBe("completed");
    expect(calls.map(c => c.label)).toEqual(["a", "d", "a", "b", "c"]);
    expect((await get(run.id)).tasks[2].attempts[0].output).toContain("节选");
    const { runs } = await cmd({ type: "team.tasks.history", projectId: mainWorktree.projectId });
    expect(runs.map(r => r.id)).toEqual([run.id]);
    await cmd({ type: "project.remove", projectId: mainWorktree.projectId });
    await expect(get(run.id)).rejects.toThrow(/找不到/);
  });

  it("limits slots globally, stops only the selected attempt and leaves a follow-up chat alone", async () => {
    const { call, calls, cmd, control, get, launch, plan, wait, mainWorktree } = await setup();
    const a = await launch(plan([task("one"), task("two"), task("three"), task("four")], 4));
    const b = await launch(plan([task("next"), task("later")], 1));
    const one = await call("one"), two = await call("two");
    await call("four");
    expect(calls).toHaveLength(4);
    await expect(cmd({ type: "project.remove", projectId: mainWorktree.projectId })).rejects.toThrow(/任务/);
    await expect(cmd({ type: "session.delete", sessionId: one.req.sessionId })).rejects.toThrow(/任务/);
    await control({ action: "stop", taskId: "one", attemptId: a.tasks[0].attempts[0].id, runId: a.id, version: 0 });
    expect(one.signal.aborted).toBe(true);
    expect(two.signal.aborted).toBe(false);
    const next = await call("next");
    expect(calls).toHaveLength(5);
    two.finish();
    await wait(a.id, run => run.tasks[1].state === "succeeded");
    await cmd({ type: "session.send", sessionId: two.req.sessionId, prompt: "继续" });
    const followup = await call("followup");
    await control({ action: "cancel", runId: a.id, version: 1 });
    await wait(a.id, run => run.state === "canceled");
    expect(followup.signal.aborted).toBe(false);
    followup.finish();
    expect(next.signal.aborted).toBe(false);
    await control({ action: "cancel", runId: b.id, version: 0 });
    await wait(b.id, run => run.state === "canceled");
    expect((await get(a.id)).tasks.map(t => t.state)).toEqual(["canceled", "succeeded", "canceled", "canceled"]);
    expect(calls.map(c => c.label)).not.toContain("later");
  });

  it("pins the selected commit, isolates parallel edits and creates a fresh branch on retry", async () => {
    const { project, server, launch, plan, call, control, wait } = await setup(true);
    writeFileSync(join(project, "base.txt"), "uncommitted");
    const input = plan([task("w1", [], true), task("w2", [], true), task("report", ["w1", "w2"])]);
    const [a, b] = await Promise.all([launch(input), launch(input)]);
    expect(a.id).toBe(b.id);
    const one = await call("w1"), two = await call("w2");
    expect(one.req.cwd).not.toBe(two.req.cwd);
    expect(readFileSync(join(one.req.cwd, "base.txt"), "utf8").trim()).toBe("BASE");
    writeFileSync(join(one.req.cwd, "failed.txt"), "partial");
    writeFileSync(join(two.req.cwd, "success.txt"), "evidence\n");
    one.fail();
    two.finish();
    const failed = await wait(a.id, run => run.state === "failed");
    expect(failed.tasks[0].attempts[0].diff?.files).toContain("failed.txt");
    await control({ action: "retry-unfinished", version: 0, runId: a.id });
    const retry = await call("w1", 1);
    expect(retry.req.cwd).not.toBe(one.req.cwd);
    expect(existsSync(join(retry.req.cwd, "failed.txt"))).toBe(false);
    retry.finish();
    const report = await call("report");
    expect(report.req.prompt).toContain("success.txt");
    expect(report.req.prompt).not.toContain("failed.txt");
    expect(report.req.cwd).toBe(project);
    report.finish();
    const done = await wait(a.id, run => run.state === "completed");
    const branches = done.tasks.flatMap(t => t.attempts).filter(attempt => attempt.branch);
    expect(new Set(branches.map(t => t.branch)).size).toBe(3);
    for (const attempt of branches) expect(server.store.getWorktree(attempt.worktreeId!)?.baseCommit).toBe(a.baseCommit);
    expect(readFileSync(join(project, "base.txt"), "utf8")).toBe("uncommitted");
    expect(existsSync(join(project, "success.txt"))).toBe(false);
    expect(dispatchReport(done)).toContain("success.txt");
  });

  it("restores completed replies but does not replay interrupted or pending requests after restart", async () => {
    const { server, dataDir, launch, plan, call, wait, calls } = await setup();
    const input = plan([task("a"), task("b")]);
    const { id } = await launch(input);
    (await call("a")).finish();
    (await call("b")).finish();
    const run = await wait(id, r => r.state === "completed");
    const repository = new DispatchRepository(server.store);
    run.state = "running";
    run.endedAt = undefined;
    for (const t of run.tasks) {
      t.state = "running";
      t.attempts[0].state = "running";
      t.attempts[0].output = undefined;
    }
    run.tasks[1].attempts[0].messageId = "lost";
    run.tasks.push({ ...task("c"), state: "queued", attempts: [] });
    repository.save(run, "test-crash");
    await server.close();
    runtime = undefined;
    const reopened = runtime = await createFlowServer({ dataDir, port: 0 });
    const restored = await reopened.executeCommand({ type: "team.tasks.get", runId: id });
    expect(restored.run.tasks.map(t => t.state)).toEqual(["succeeded", "failed", "canceled"]);
    expect(restored.run.tasks[0].attempts[0].output).toBe("answer-a");
    expect(restored.run.tasks[1].attempts[0].error).toContain("中断");
    expect(calls).toHaveLength(2);
  });
});
