import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  dispatchActive, dispatchCounts, dispatchLimits, dispatchSessionPolicy, normalizeDispatch, unfinishedParents,
  type DispatchAttempt, type DispatchControl, type DispatchPlan, type DispatchTask, type DispatchTaskSpec,
  type TaskDispatch, type WorktreeRecord,
} from "@flow/shared";
import type { AgentSettingsService } from "../adapters/agentSettings.js";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { runGit } from "../git/runGit.js";
import type { GitWorktreeManager } from "../git/worktreeManager.js";
import type { AgentSessionService } from "../sessions/agentSessionService.js";
import { DispatchRepository } from "./dispatchRepository.js";
import { dispatchPrompt, excerpt, markStopped, recordReply, settle } from "./dispatchRuntime.js";

type Sessions = Pick<AgentSessionService, "createSession" | "sendMessage" | "waitForTurnIdle" | "abortTurn">;
type Pending = { fingerprint: string; worktreeId: string; result: Promise<TaskDispatch> };

export class TaskDispatcher {
  readonly records: DispatchRepository;
  private preparing = new Map<string, Pending>();
  private active = new Map<string, TaskDispatch>();
  private jobs = new Set<Promise<void>>();
  private closing = false;

  constructor(
    private store: FlowSqliteStore,
    private worktrees: GitWorktreeManager,
    private sessions: Sessions,
    private agents: Pick<AgentSettingsService, "assertAvailable">,
    private ensureGitIdle: (id: string) => void,
  ) {
    this.records = new DispatchRepository(store);
  }

  isBusy(worktreeId: string) {
    return [...this.preparing.values()].some(p => p.worktreeId === worktreeId) ||
      [...this.active.values()].some(run => run.worktreeId === worktreeId ||
        run.tasks.some(t => (t.state === "running" || t.state === "stopping") && t.attempts.at(-1)?.worktreeId === worktreeId));
  }

  ownsTurn(sessionId: string) {
    return [...this.active.values()].some(run => run.tasks.some(t =>
      (t.state === "running" || t.state === "stopping") && t.attempts.at(-1)?.sessionId === sessionId));
  }

  private source(worktreeId: string, projectId?: string) {
    this.ensureGitIdle(worktreeId);
    const wt = this.store.getWorktree(worktreeId);
    if (!wt || wt.status === "archived" || (projectId && wt.projectId !== projectId) || !existsSync(wt.path))
      throw new Error("来源工作区不可用，请重新选择");
    return wt;
  }

  private checkAgent(task: DispatchTaskSpec) {
    const bot = task.botId ? this.store.getRoleBot(task.botId) : undefined;
    if (task.botId && (!bot || bot.providerId !== task.providerId || bot.policy !== task.policy))
      throw new Error("「" + task.title + "」的角色或权限已变更，请重新选择");
    const sessionPolicy = dispatchSessionPolicy(task.providerId, task.policy);
    if (!sessionPolicy) throw new Error("「" + task.title + "」的智能体不支持此权限，请重新选择");
    this.agents.assertAvailable(task.providerId, "chat", sessionPolicy);
    return { bot, sessionPolicy };
  }

  async start(input: DispatchPlan) {
    if (this.closing) throw new Error("服务正在退出");
    const plan = normalizeDispatch(input);
    const fingerprint = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
    const prior = this.preparing.get(plan.requestId) ?? this.records.request(plan.requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Error("这次分派已经提交过，请打开原记录或新建一批");
      return "result" in prior ? prior.result : prior.run;
    }
    // Reserve the request before the first Git await. Concurrent HTTP retries
    // share the same result, even if the original response never reached the UI.
    const result = Promise.resolve().then(() => this.prepare(plan, fingerprint));
    this.preparing.set(plan.requestId, { fingerprint, result, worktreeId: plan.worktreeId });
    try { return await result; }
    finally { this.preparing.delete(plan.requestId); }
  }

  private async prepare(plan: DispatchPlan, fingerprint: string) {
    const wt = this.source(plan.worktreeId);
    const tasks = plan.tasks.map((task): DispatchTask => {
      const { bot } = this.checkAgent(task);
      return { ...task, botName: bot?.name, state: "queued", attempts: [] };
    });
    let baseCommit: string | undefined;
    if (tasks.some(t => t.policy === "worktree_write")) {
      if (!this.store.getProject(wt.projectId)?.isGitRepo) throw new Error("普通目录仅支持只读任务");
      try {
        baseCommit = (await runGit(wt.path, ["rev-parse", "--verify", "HEAD^{commit}"], undefined, { timeout: 15000 })).stdout.trim();
      } catch {
        throw new Error("无法读取来源工作区的 HEAD，请先确认仓库已有提交");
      }
    }
    if (this.closing) throw new Error("服务正在退出");
    const now = new Date().toISOString();
    const run: TaskDispatch = { ...plan, tasks, id: randomUUID(), projectId: wt.projectId, sourceName: wt.name,
      baseCommit, createdAt: now, updatedAt: now, state: "running", revision: 0, controlVersion: 0 };
    this.records.save(run, "created", fingerprint);
    this.active.set(run.id, run);
    this.pump();
    return structuredClone(run);
  }

  control(command: DispatchControl) {
    if (this.closing) throw new Error("服务正在退出");
    const run = this.active.get(command.runId) ?? this.records.get(command.runId);
    if (run.controlVersion !== command.version || run.state === "stopping") throw new Error("分派状态已变化，请确认后再操作");
    const retry = (tasks: DispatchTask[]) => {
      if (!tasks.length) throw new Error("没有可重试的任务");
      this.source(run.worktreeId, run.projectId);
      for (const t of tasks) this.checkAgent(t);
      for (const t of tasks) t.state = "queued";
      if (run.state !== "paused") run.state = "running";
      run.endedAt = undefined;
      run.interruptedAt = undefined;
    };
    switch (command.action) {
      case "pause":
        if (run.state !== "running") throw new Error("当前无法暂停");
        run.state = "paused";
        break;
      case "resume":
        if (run.state !== "paused") throw new Error("当前没有暂停的分派");
        this.source(run.worktreeId, run.projectId);
        run.state = "running";
        break;
      case "cancel":
        if (!dispatchActive(run.state)) throw new Error("分派已结束");
        run.state = "stopping";
        run.tasks.forEach(markStopped);
        break;
      case "stop":
      case "retry": {
        const task = run.tasks.find(t => t.id === command.taskId);
        if (!task || task.attempts.at(-1)?.id !== command.attemptId) throw new Error("任务已更新，请确认后再操作");
        if (command.action === "stop" && ["running", "queued"].includes(task.state)) markStopped(task);
        else if (command.action === "retry" && ["failed", "canceled"].includes(task.state)) retry([task]);
        else throw new Error("该任务当前无法执行此操作");
        break;
      }
      case "retry-unfinished":
        if (dispatchActive(run.state)) throw new Error("请等待分派结束");
        retry(run.tasks.filter(t => t.state === "failed" || t.state === "canceled"));
        break;
      default: throw new Error("未知的调度操作");
    }
    run.controlVersion++;
    this.save(run, command.action);
    this.abortStopping(run);
    this.pump();
    return structuredClone(run);
  }

  private abortStopping(run: TaskDispatch) {
    for (const task of run.tasks) {
      if (task.state !== "stopping") continue;
      const attempt = task.attempts.at(-1)!;
      // Never abort a later follow-up that happens to share this session.
      if (attempt.sessionId && attempt.messageId) this.sessions.abortTurn(attempt.sessionId, attempt.messageId);
    }
  }

  private save(run: TaskDispatch, event: string) {
    settle(run);
    this.records.save(run, event);
    if (dispatchActive(run.state)) this.active.set(run.id, run);
    else this.active.delete(run.id);
  }

  // Refill as each attempt settles. Rotating the selected run to the tail also
  // gives other projects a slot without introducing a barrier between waves.
  private pump() {
    while (!this.closing && this.jobs.size < dispatchLimits.concurrency) {
      let next: { run: TaskDispatch; task: DispatchTask } | undefined;
      for (const run of this.active.values()) {
        if (run.state !== "running" || dispatchCounts(run).active >= run.concurrency) continue;
        const task = run.tasks.find(t => t.state === "queued" && !unfinishedParents(run, t).length);
        if (task) { next = { run, task }; break; }
      }
      if (!next) break;
      const { run, task } = next;
      this.active.delete(run.id);
      const attempt: DispatchAttempt = { id: randomUUID(), startedAt: new Date().toISOString(), state: "running" };
      task.attempts.push(attempt);
      task.stoppedBeforeStart = undefined;
      task.state = "running";
      this.save(run, "started");
      const job = Promise.resolve().then(() => this.execute(run, task, attempt)).finally(() => {
        this.jobs.delete(job);
        this.pump();
      });
      this.jobs.add(job);
    }
  }

  private async checkout(run: TaskDispatch, task: DispatchTask) {
    const wt = this.source(run.worktreeId, run.projectId);
    if (task.policy === "plan_readonly") return wt;
    const project = this.store.getProject(run.projectId);
    if (!project?.isGitRepo || !run.baseCommit) throw new Error("缺少写入任务所需的 Git 提交");
    const index = run.tasks.indexOf(task) + 1;
    const child = await this.worktrees.createIsolatedWorktree({
      project, baseRef: run.baseCommit, parentWorktreeId: wt.id,
      name: "dispatch-" + run.id.slice(0, 6) + "-" + index + "-" + task.attempts.length,
      comment: run.title + " · " + task.title,
    });
    // Even if cancellation arrived during git worktree add, register the checkout
    // so no branch or working directory disappears from the user's workspace.
    child.name = task.title + " · " + child.branch.slice(-6);
    this.store.insertWorktree(child);
    return child;
  }

  private async diff(wt: WorktreeRecord): Promise<DispatchAttempt["diff"]> {
    try {
      const snapshot = await this.worktrees.getDiffSnapshot(wt);
      if (snapshot.error || snapshot.headCommit === "MISSING") throw new Error();
      const files = snapshot.changedFiles;
      return { total: files.length, files: files.slice(0, 128).map(f => f.path).filter(path => path.length <= 256),
        additions: files.reduce((n, f) => n + f.additions, 0), deletions: files.reduce((n, f) => n + f.deletions, 0) };
    } catch {
      return { total: 0, files: [], additions: 0, deletions: 0, error: "未能读取改动，请打开独立工作区核对" };
    }
  }

  private async execute(run: TaskDispatch, task: DispatchTask, attempt: DispatchAttempt) {
    let wt: WorktreeRecord | undefined;
    const stopping = () => this.closing || task.state === "stopping";
    try {
      if (stopping()) return;
      this.checkAgent(task);
      wt = await this.checkout(run, task);
      attempt.worktreeId = wt.id;
      if (task.policy === "worktree_write") attempt.branch = wt.branch;
      if (stopping()) return;
      const { sessionPolicy } = this.checkAgent(task);
      const { session } = await this.sessions.createSession({
        worktreeId: wt.id, providerId: task.providerId, botId: task.botId, model: task.model,
        effort: task.effort, fast: task.fast,
        policy: sessionPolicy, surface: "chat", title: task.title + " · " + run.title,
      });
      attempt.sessionId = session.id;
      attempt.model = session.model;
      attempt.effort = session.effort;
      attempt.fast = session.fast;
      if (stopping()) return;
      const { assistantMessage } = await this.sessions.sendMessage(session.id, dispatchPrompt(run, task), [], undefined, undefined, {
        runId: run.id, title: task.title, summary: task.id === run.summaryId,
        readOnly: task.policy === "plan_readonly",
        dependencies: run.tasks.filter(t => task.dependsOn.includes(t.id)).map(t => t.title),
      });
      attempt.messageId = assistantMessage.id;
      this.records.save(run, "linked");
      if (stopping()) this.sessions.abortTurn(session.id, assistantMessage.id);
      // Await the actual transport shutdown and checkpoint. Do not release a
      // concurrency slot merely because a stop signal was sent.
      const ended = await this.sessions.waitForTurnIdle(session.id);
      const reply = this.store.listSessionMessages(session.id).find(msg => msg.id === assistantMessage.id);
      recordReply(attempt, reply, ended?.lastError);
    } catch (error) {
      attempt.state = "failed";
      attempt.error = excerpt(error instanceof Error ? error.message : String(error), 600);
    } finally {
      if (wt && task.policy === "worktree_write") attempt.diff = await this.diff(wt);
      if (stopping()) attempt.state = "canceled";
      attempt.endedAt = new Date().toISOString();
      task.state = attempt.state;
      this.save(run, "settled");
    }
  }

  // A service restart never repeats a paid request or reuses a dirty checkout.
  // A reply may have committed immediately before interruption. Recover that
  // exact message only, and leave all unfinished work for explicit retry.
  recover() {
    for (const run of this.records.interrupted()) {
      run.interruptedAt = new Date().toISOString();
      for (const task of run.tasks) {
        if (task.state === "queued") markStopped(task);
        if (task.state !== "running" && task.state !== "stopping") continue;
        const attempt = task.attempts.at(-1)!;
        const reply = attempt.sessionId && attempt.messageId
          ? this.store.listSessionMessages(attempt.sessionId).find(m => m.id === attempt.messageId) : undefined;
        recordReply(attempt, reply, "上次运行中断，未自动重发。请先核对原会话和改动。");
        attempt.endedAt = new Date().toISOString();
        task.state = attempt.state;
      }
      run.controlVersion++;
      this.save(run, "interrupted");
    }
  }

  async close() {
    this.closing = true;
    for (const run of this.active.values()) {
      run.state = "stopping";
      run.interruptedAt = new Date().toISOString();
      run.tasks.forEach(markStopped);
      run.controlVersion++;
      this.save(run, "stopping");
      this.abortStopping(run);
    }
    await Promise.allSettled([...this.preparing.values()].map(p => p.result));
    await Promise.allSettled(this.jobs);
  }
}
