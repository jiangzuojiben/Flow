import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { onlyWhitespaceCheck, testActive, testLimits, type DeliveryContext, type TestBadge, type TestPlan, type TestRecord } from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { inspectTree } from "../git/integrationStatus.js";
import { runCommand } from "../workflow/runCommand.js";
import { changed, type DeliveryWorkspace } from "./context.js";

interface Job {
  record: TestRecord;
  revision: string;
  controller: AbortController;
  release: () => void;
  task?: Promise<void>;
}

export function testPlan(plan: TestPlan): TestPlan {
  if (!plan || !Array.isArray(plan.commands) || !plan.commands.length || plan.commands.length > testLimits.steps ||
      plan.commands.some(c => typeof c !== "string" || !c.trim() || c.length > testLimits.command || /[\r\n\0]/.test(c)))
    throw new Error("请填写 1 至 12 条单行测试命令，每条不超过 1,600 字。");
  if (!Number.isInteger(plan.minutes) || plan.minutes < 1 || plan.minutes > testLimits.minutes)
    throw new Error("单步超时应为 1 至 60 分钟。");
  return { commands: plan.commands.map(c => c.trim()), minutes: plan.minutes };
}

function environment() {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: "1", NO_COLOR: "1", GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" };
  for (const key of Object.keys(env)) {
    if (/TOKEN|PASSWORD|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|^FLOW_|^ELECTRON_|^NODE_OPTIONS$|^GIT_ASKPASS$/i.test(key))
      delete env[key];
  }
  return env;
}

function tail(text: string) {
  return stripVTControlCharacters(text.slice(-12500))
    .replace(/\b(gh[pousr]_|github_pat_|sk-)[\w-]{12,}/gi, "$1…")
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1…@")
    // Remove the whole header first. Masking only the first token would
    // leave the value after "Bearer", "Basic" or another scheme visible.
    .replace(/(\b(?:proxy-)?authorization["']?[ \t]*[:=][ \t]*["']?)[^\r\n"']*/gi, "$1…")
    .replace(/((?:bearer|token|secret|api[_-]?key|password|authorization)[\s:="']+)[^\s"',]+/gi, "$1…")
    .replace(/\r\n?/g, "\n").slice(-10000);
}

function badge({ steps, minutes, reason, ...result }: TestRecord): TestBadge { return result; }
function finish(record: TestRecord, phase: TestRecord["phase"], reason?: string) {
  record.phase = phase;
  record.endedAt = Date.now();
  record.reason = reason;
  for (const step of record.steps) {
    if (step.phase === "queued") step.phase = "skipped";
    if (step.phase === "running") {
      step.phase = phase;
      step.endedAt = record.endedAt;
    }
  }
}

export class VerificationQueue {
  private jobs = new Map<string, Job>();
  private closed = false;

  constructor(private store: FlowSqliteStore, private workspace: DeliveryWorkspace) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS verification_runs (
      id TEXT PRIMARY KEY, worktree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
      active INTEGER NOT NULL, summary TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS verification_by_tree ON verification_runs(worktree_id);`);
    // Resume showing evidence on restart, never re-execute shell commands.
    for (const row of store.db.prepare("SELECT data FROM verification_runs WHERE active=1").all()) {
      const record: TestRecord = JSON.parse(String(row.data));
      finish(record, "interrupted", "上次运行时已退出。请在本机确认进程状态后再重试。");
      this.save(record);
    }
  }

  private save(r: TestRecord) {
    this.store.db.prepare(`INSERT INTO verification_runs (id, worktree_id, active, summary, data) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET active=excluded.active,summary=excluded.summary,data=excluded.data`)
      .run(r.id, r.worktreeId, Number(testActive(r.phase)), JSON.stringify(badge(r)), JSON.stringify(r));
  }

  activity(): TestBadge[] {
    return this.store.db.prepare(`SELECT summary FROM verification_runs WHERE rowid IN
      (SELECT MAX(rowid) FROM verification_runs GROUP BY worktree_id) ORDER BY rowid DESC`).all()
      .map(row => JSON.parse(String(row.summary)));
  }

  latest(id: string): TestBadge | undefined {
    const row = this.store.db.prepare("SELECT summary FROM verification_runs WHERE worktree_id=? ORDER BY rowid DESC LIMIT 1").get(id);
    return row && JSON.parse(String(row.summary));
  }

  records(id: string): TestRecord[] {
    this.workspace.get(id);
    const current = this.jobs.get(id)?.record;
    return this.store.db.prepare("SELECT id,data FROM verification_runs WHERE worktree_id=? ORDER BY rowid DESC LIMIT ?")
      .all(id, testLimits.retained).map(row => current?.id === row.id ? structuredClone(current) : JSON.parse(String(row.data)));
  }

  start(context: DeliveryContext, plan: TestPlan, release: () => void) {
    if (this.closed) throw new Error("运行时正在退出。");
    const { tree } = context;
    if (tree.error || tree.operation || this.jobs.has(tree.worktreeId)) throw new Error(tree.error || "工作树正在处理其他操作。");
    const { commands, minutes } = testPlan(plan);
    const record: TestRecord = { id: randomUUID(), worktreeId: tree.worktreeId, head: tree.head, branch: tree.branch,
      dirty: !!tree.dirty, whitespaceOnly: onlyWhitespaceCheck(commands), createdAt: Date.now(),
      minutes, phase: "queued", total: commands.length, passed: 0,
      steps: commands.map(command => ({ command, phase: "queued" })) };
    this.save(record);
    this.store.db.prepare(`DELETE FROM verification_runs WHERE rowid IN
      (SELECT rowid FROM verification_runs WHERE worktree_id=? ORDER BY rowid DESC LIMIT -1 OFFSET ?)`)
      .run(tree.worktreeId, testLimits.retained);
    this.jobs.set(tree.worktreeId, { record, revision: context.revision, release, controller: new AbortController() });
    this.drain();
    return structuredClone(record);
  }

  stop(id: string, runId: string) {
    const job = this.jobs.get(id);
    if (!job || job.record.id !== runId) throw new Error("该次测试已结束或已被替换。");
    job.controller.abort();
    if (job.task) {
      job.record.phase = "stopping";
      this.save(job.record);
    } else {
      finish(job.record, "cancelled", "已取消排队。");
      this.done(job);
    }
    return structuredClone(job.record);
  }

  private done(job: Job) {
    this.jobs.delete(job.record.worktreeId);
    try { this.save(job.record); }
    finally { job.release(); this.drain(); }
  }

  private drain() {
    if (this.closed) return;
    let slots = testLimits.slots - [...this.jobs.values()].filter(j => j.task).length;
    for (const job of this.jobs.values()) {
      if (job.task) continue;
      if (slots-- <= 0) break;
      job.task = this.execute(job).catch(error => {
        if (job.controller.signal.aborted) finish(job.record, "cancelled", "测试已停止。");
        else finish(job.record, "stale", error instanceof Error ? error.message : changed);
      }).finally(() => this.done(job)).catch(() => console.warn("测试结果未能保存，请核对本机存储。"));
    }
  }

  private async execute({ record: r, controller: { signal }, revision }: Job) {
    const wt = this.workspace.get(r.worktreeId);
    await this.workspace.inspect(wt.id, revision);
    for (const step of r.steps) {
      signal.throwIfAborted();
      r.phase = step.phase = "running";
      step.startedAt = Date.now();
      this.save(r);
      let out = "", err = "";
      const result = await runCommand(wt.path, step.command, signal, r.minutes * 60000, {
        env: environment(),
        output(stream, part) {
          if (stream === "stdout") step.stdout = tail(out = (out + part).slice(-12500));
          else step.stderr = tail(err = (err + part).slice(-12500));
        },
      });
      signal.throwIfAborted();
      step.endedAt = Date.now();
      step.exitCode = result.exitCode;
      step.phase = result.ok ? "passed" : "failed";
      if (!result.ok) {
        if (!err || result.stderr.includes("命令执行超时")) step.stderr = tail(result.stderr);
        return finish(r, "failed", "第 " + (r.passed + 1) + " 步未通过，已停止后续命令。");
      }
      r.passed++;
      this.save(r);
      if (r.passed < r.total) {
        const { info } = await inspectTree(wt);
        if (info.head !== r.head || info.operation || info.error || !r.dirty && info.dirty) throw new Error(changed);
      }
    }
    await this.workspace.inspect(wt.id, revision);
    signal.throwIfAborted();
    finish(r, "passed", r.dirty ? "测试包含未提交文件，不能作为提交通过的证据。" : undefined);
  }

  async close() {
    this.closed = true;
    const active = [...this.jobs.values()];
    for (const j of active) this.stop(j.record.worktreeId, j.record.id);
    await Promise.allSettled(active.map(j => j.task));
  }
}
