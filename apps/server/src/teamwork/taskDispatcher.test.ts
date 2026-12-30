import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dispatchReport, normalizeDispatch, type DispatchControl, type DispatchPlan, type DispatchTaskSpec, type TaskDispatch,
} from "@flow/shared";
import { MockAgentAdapter } from "../adapters/cliAdapters.js";
import { CatalogAdapter } from "../adapters/acpAdapter.js";
import type { AgentTurnRequest } from "../adapters/types.js";
import { runGit } from "../git/runGit.js";
import { GitWorktreeManager } from "../git/worktreeManager.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { DispatchRepository } from "./dispatchRepository.js";

let runtime: FlowServerHandle | undefined;
let root: string | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
    expect(fast.req.systemPrompt).toContain("[Flow 任务分派]");
    expect(fast.req.systemPrompt).not.toContain("flow-tickets");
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
    const events = server.store.getSnapshot().recentEvents;
    expect(events.find(e => e.type === "session.turn.completed" && e.entityId === final.req.sessionId)?.payload.dispatchId).toBe(id);
    expect(events.find(e => e.type === "dispatch.settled" && e.entityId === id)?.payload.revision).toBe(done.revision);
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

  it("keeps a checkout canceled during Git setup discoverable without sending a request", async () => {
    const { server, plan, launch, control, wait, calls } = await setup(true);
    const add = GitWorktreeManager.prototype.createIsolatedWorktree;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let path: string | undefined;
    vi.spyOn(GitWorktreeManager.prototype, "createIsolatedWorktree").mockImplementationOnce(
      async function (this: GitWorktreeManager, params) {
        const wt = await add.call(this, params);
        path = wt.path;
        await gate;
        return wt;
      });
    const run = await launch(plan([task("writing", [], true), task("later")], 1));
    try {
      await vi.waitFor(() => expect(path).toBeTruthy(), { timeout: 8000 });
      const stopping = await control({ action: "cancel", runId: run.id, version: 0 });
      expect(stopping.state).toBe("stopping");
      expect(stopping.tasks.map(t => t.state)).toEqual(["stopping", "canceled"]);
    } finally { release(); }
    const done = await wait(run.id, r => r.state === "canceled");
    const attempt = done.tasks[0].attempts[0];
    expect(server.store.getWorktree(attempt.worktreeId!)?.path).toBe(path);
    expect(attempt.sessionId).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(dispatchReport(done)).toContain("已保留独立工作树");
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
    writeFileSync(join(two.req.cwd, "base.txt"), "branch two\n");
    one.fail();
    two.finish();
    const failed = await wait(a.id, run => run.state === "failed");
    expect(failed.tasks[0].attempts[0].diff?.files).toContain("failed.txt");
    await control({ action: "retry-unfinished", version: 0, runId: a.id });
    const retry = await call("w1", 1);
    expect(retry.req.cwd).not.toBe(one.req.cwd);
    expect(existsSync(join(retry.req.cwd, "failed.txt"))).toBe(false);
    writeFileSync(join(retry.req.cwd, "base.txt"), "branch one retry\n");
    retry.finish();
    const report = await call("report");
    expect(report.req.prompt).toContain("success.txt");
    expect(report.req.prompt).not.toContain("failed.txt");
    expect(realpathSync.native(report.req.cwd)).toBe(realpathSync.native(project));
    report.finish();
    const done = await wait(a.id, run => run.state === "completed");
    const branches = done.tasks.flatMap(t => t.attempts).filter(attempt => attempt.branch);
    expect(new Set(branches.map(t => t.branch)).size).toBe(3);
    for (const attempt of branches) expect(server.store.getWorktree(attempt.worktreeId!)?.baseCommit).toBe(a.baseCommit);
    expect(readFileSync(join(project, "base.txt"), "utf8")).toBe("uncommitted");
    expect(existsSync(join(project, "success.txt"))).toBe(false);
    expect(dispatchReport(done)).toContain("success.txt");
    expect(dispatchReport(done)).toContain("base.txt · 任务 1、2");
  });

  it("runs two offline CLI transports concurrently and routes each question to its own chat", async () => {
    const { server, cmd, plan, launch, wait, call } = await setup();
    const win = process.platform === "win32";
    const file = join(root!, win ? "Offline Agent.cmd" : "Offline Agent");
    const fixture = fileURLToPath(new URL("../../../../scripts/fixtures/agent.mjs", import.meta.url));
    vi.stubEnv("CODEX_HOME", join(root!, "codex-home"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(root!, "claude-home"));
    vi.stubEnv("TEST_INVOCATIONS", join(root!, "turns.jsonl"));
    writeFileSync(file, win
      ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${fixture}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
    for (const id of ["claude", "codex"] as const) {
      const { agents } = await cmd({ type: "agents.update", change: { kind: "profile", id,
        patch: { command: file, args: "--test-questions", permission: "plan_readonly" } } });
      expect(agents.find(a => a.providerId === id)?.binaryPath).toBe(file);
    }
    const { bot } = await cmd({ type: "bot.save", name: "离线评审", role: "reviewer", providerId: "claude",
      policy: "plan_readonly", model: "offline", systemPrompt: "只读检查" });
    const input = plan([
      { ...task("scope"), providerId: "claude", botId: bot.id, effort: "medium" },
      { ...task("proof"), providerId: "codex", model: "offline", effort: "high", fast: true },
      task("summary", ["scope", "proof"]),
    ]);
    const { id } = await launch({ ...input, summaryId: "summary" });
    const live = await wait(id, r => r.tasks[0].state === "running" && r.tasks[1].state === "running" &&
      server.store.getSnapshot().agentApprovals?.length === 2);
    const [a, b] = live.tasks.map(t => t.attempts[0]);
    expect(a).toMatchObject({ model: "offline", effort: "medium" });
    expect(b).toMatchObject({ model: "offline", effort: "high", fast: true });
    expect(a.sessionId).not.toBe(b.sessionId);
    const requests = server.store.getSnapshot().agentApprovals!;
    for (const attempt of [b, a]) {
      const question = requests.find(q => q.sessionId === attempt.sessionId)!;
      expect(question.questions?.length).toBe(2);
      await cmd({ type: "agents.answer", id: question.id, answers: [["登录页面"], ["验证中文"]] });
      if (attempt === b) {
        await wait(id, r => r.tasks[1].state === "succeeded" && r.tasks[2].state === "queued");
        expect(server.store.getSnapshot().agentApprovals?.map(q => q.sessionId)).toEqual([a.sessionId]);
      }
    }
    const report = await call("summary");
    expect(report.req.prompt).toContain("已收到回答");
    expect(report.req.prompt).not.toContain("验证中文");
    report.finish("已汇总");
    const done = await wait(id, r => r.state === "completed");
    expect(dispatchReport(done)).toContain("offline · high · 快速");
    expect(server.store.getSnapshot().agentApprovals).toEqual([]);
  });

  it("keeps Mock fixture commands inert in task goals and produces a bounded, clearly simulated summary", async () => {
    const { launch, project, plan, wait, server } = await setup();
    vi.restoreAllMocks();
    const input = plan([task("read"), task("report", ["read"])]);
    input.goal = "[FLOW_TEAM_REVIEWER] [SIMULATE_RO_VIOLATION] [FLOW_TEAM_WRITER]";
    const { id } = await launch({ ...input, summaryId: "report" });
    const done = await wait(id, r => r.state === "completed");
    expect(existsSync(join(project, "unauthorized-reviewer-edit.txt"))).toBe(false);
    const report = done.tasks.at(-1)!.attempts[0];
    expect(report.output).toContain("Flow Mock 模拟汇总");
    expect(report.output).toContain("已接收 1 项前置结果");
    expect(report.output).not.toContain("SIMULATE_RO_VIOLATION");
    expect(server.store.listSessionMessages(report.sessionId!)).toHaveLength(2);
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

  it("maps ACP agents such as Antigravity to auto (worktree_write) and guarded read-only ask (plan_readonly)", async () => {
    const { server, plan, launch, wait } = await setup(true);
    const agy = server.store.getSnapshot().installedAgents.find(a => a.providerId === "antigravity");
    if (agy) {
      agy.installed = true;
      agy.enabled = true;
      agy.supportsStructuredChat = true;
    }
    const seen: AgentTurnRequest[] = [];
    vi.spyOn(CatalogAdapter.prototype, "runTurn").mockImplementation(async (req, onEvent) => {
      seen.push(req);
      onEvent({ type: "text_delta", text: "agy-ok" });
      return { outputText: "agy-ok", outputImages: [], thinkingText: "", providerSessionId: "agy-sess-" + seen.length, exitCode: 0, durationMs: 5 };
    });
    const { id } = await launch(plan([
      { ...task("write-agy", [], true), providerId: "antigravity", model: "gemini-4-neon", effort: "high" },
      { ...task("read-agy", ["write-agy"], false), providerId: "antigravity", model: "gemini-4-neon", effort: "high" },
    ], 1));
    const done = await wait(id, r => r.state === "completed");
    expect(done.tasks.map(t => t.state)).toEqual(["succeeded", "succeeded"]);
    expect(done.tasks[0].attempts[0].branch).toBeTruthy();
    expect(done.tasks[1].attempts[0].branch).toBeUndefined();
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ providerId: "antigravity", policy: "auto", model: "gemini-4-neon", effort: "high" });
    expect(seen[0].readOnly).toBeUndefined();
    expect(seen[1]).toMatchObject({ providerId: "antigravity", policy: "ask", readOnly: true, model: "gemini-4-neon", effort: "high" });
  });
});
