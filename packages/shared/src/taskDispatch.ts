import { AGENT_CATALOG, agentNames, isAgentId, type AgentProviderId } from "./agentCatalog.ts";
import { agentPermissions, supportsEffort, type AgentPermission } from "./agents.ts";
import type { PermissionPolicy } from "./domain.js";

export const dispatchLimits = { tasks: 12, concurrency: 4, title: 96, goal: 4000, prompt: 4000, excerpt: 3000 } as const;

export interface DispatchTaskSpec {
  id: string;
  title: string;
  prompt: string;
  providerId: AgentProviderId;
  botId?: string;
  model?: string;
  effort?: string;
  fast?: boolean;
  policy: PermissionPolicy;
  dependsOn: string[];
}

export interface DispatchPlan {
  requestId: string;
  worktreeId: string;
  title: string;
  goal: string;
  concurrency: number;
  /** Optional read-only synthesis step, always dependent on every other task. */
  summaryId?: string;
  tasks: DispatchTaskSpec[];
}

export type DispatchTaskState = "queued" | "running" | "stopping" | "succeeded" | "failed" | "canceled" | "blocked";
export type DispatchState = "running" | "paused" | "stopping" | "completed" | "failed" | "canceled";

export interface DispatchAttempt {
  id: string;
  state: Exclude<DispatchTaskState, "queued" | "blocked">;
  startedAt: string;
  endedAt?: string;
  sessionId?: string;
  messageId?: string;
  model?: string;
  effort?: string;
  fast?: boolean;
  worktreeId?: string;
  branch?: string;
  diff?: { total: number; files: string[]; additions: number; deletions: number; error?: string };
  output?: string;
  error?: string;
}

export interface DispatchTask extends DispatchTaskSpec {
  state: DispatchTaskState;
  botName?: string;
  stoppedBeforeStart?: boolean;
  attempts: DispatchAttempt[];
}

export interface TaskDispatch extends Omit<DispatchPlan, "tasks"> {
  id: string;
  projectId: string;
  sourceName: string;
  baseCommit?: string;
  state: DispatchState;
  revision: number;
  /** Changes only on a human action, so a streaming update won't invalidate a click. */
  controlVersion: number;
  interruptedAt?: string;
  tasks: DispatchTask[];
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export type DispatchControl = {
  runId: string;
  version: number;
} & (
  | { action: "pause" | "resume" | "cancel" | "retry-unfinished" }
  | { action: "stop" | "retry"; taskId: string; attemptId?: string }
);

// No prompts, output or tool logs on the hot snapshot path. Fetch details by id.
export interface DispatchSummary extends Pick<TaskDispatch,
  "id" | "projectId" | "worktreeId" | "title" | "state" | "updatedAt" | "revision"> {
  tasks: { state: DispatchTaskState; sessionId?: string }[];
}

export const dispatchTaskLabels: Record<DispatchTaskState, string> = {
  queued: "排队中", running: "执行中", stopping: "停止中", succeeded: "已完成",
  failed: "失败", canceled: "已停止", blocked: "受阻",
};
export const dispatchLabels: Record<DispatchState, string> = {
  running: "执行中", paused: "已暂停派发", stopping: "停止中", completed: "已完成", failed: "未全部完成", canceled: "已停止",
};

export function dispatchActive(state: DispatchState) {
  return state === "running" || state === "paused" || state === "stopping";
}

export function dispatchCounts(run: Pick<DispatchSummary, "tasks">) {
  const counts: Record<DispatchTaskState, number> = { queued: 0, running: 0, stopping: 0, succeeded: 0, failed: 0, canceled: 0, blocked: 0 };
  for (const task of run.tasks) counts[task.state]++;
  return { ...counts, total: run.tasks.length, active: counts.running + counts.stopping };
}

function required(value: unknown, name: string, limit: number) {
  if (typeof value !== "string" || !value.trim()) throw new Error("请填写" + name);
  if (value.length > limit || value.includes("\0")) throw new Error(name + "最多 " + limit + " 字，且不能包含空字符");
  return value.trim();
}

function key(value: unknown) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(value)) throw new Error("任务标识无效");
  return value;
}

export function dispatchSessionPolicy(providerId: AgentProviderId, policy: PermissionPolicy): AgentPermission | undefined {
  const perms = agentPermissions(providerId, "chat");
  if (perms.includes(policy)) return policy;
  if (AGENT_CATALOG[providerId]?.chat !== "acp") return undefined;
  // Only ACP providers with an explicit controlled automation mode ("auto" or
  // "accept-edits", e.g. Antigravity, Kimi, Copilot, Qwen Code, Goose, Droid,
  // Devin, CodeBuddy, Hermes) participate in task dispatch.
  const writePolicy: AgentPermission | undefined = perms.includes("auto")
    ? "auto"
    : perms.includes("accept-edits")
      ? "accept-edits"
      : undefined;
  if (!writePolicy) return undefined;
  if (policy === "worktree_write") return writePolicy;
  if (policy === "plan_readonly" && perms.includes("ask")) return "ask";
  return undefined;
}

export function supportsDispatchPolicy(providerId: AgentProviderId, policy: PermissionPolicy): boolean {
  return dispatchSessionPolicy(providerId, policy) !== undefined;
}

// Read a whitelist of fields on both sides of the RPC boundary. Never spread a
// client-supplied object into a run, session launch, or retry.
export function normalizeDispatch(plan: DispatchPlan): DispatchPlan {
  const title = required(plan?.title, "分派名称", dispatchLimits.title);
  const goal = required(plan.goal, "共同目标", dispatchLimits.goal);
  if (!Array.isArray(plan.tasks) || !plan.tasks.length || plan.tasks.length > dispatchLimits.tasks)
    throw new Error("每次可分派 1 至 " + dispatchLimits.tasks + " 项任务");
  if (!Number.isInteger(plan.concurrency) || plan.concurrency < 1 || plan.concurrency > dispatchLimits.concurrency)
    throw new Error("并发数应为 1 至 " + dispatchLimits.concurrency);
  const tasks = plan.tasks.map((task, i): DispatchTaskSpec => {
    const label = "任务 " + (i + 1);
    const id = key(task?.id);
    const title = required(task.title, label + " 的名称", dispatchLimits.title);
    const prompt = required(task.prompt, label + " 的具体要求", dispatchLimits.prompt);
    if (!isAgentId(task.providerId) ||
        (task.policy !== "plan_readonly" && task.policy !== "worktree_write") ||
        !supportsDispatchPolicy(task.providerId, task.policy))
      throw new Error(label + " 需要选择支持此权限的聊天智能体");
    if (!Array.isArray(task.dependsOn) || task.dependsOn.length >= dispatchLimits.tasks ||
        new Set(task.dependsOn).size !== task.dependsOn.length) throw new Error(label + " 的依赖无效或重复");
    const model = task.model === undefined || task.model === "" ? undefined : required(task.model, label + " 的模型", 256);
    if (model && /^-|[\x00-\x1f]/.test(model)) throw new Error(label + " 的模型名称无效");
    if (task.effort !== undefined && (typeof task.effort !== "string" || !/^[\w-]{1,48}$/.test(task.effort) || !supportsEffort(task.providerId)))
      throw new Error(label + " 的推理强度无效");
    if (task.fast !== undefined && (typeof task.fast !== "boolean" || task.providerId !== "codex"))
      throw new Error(label + " 不支持此速度设置");
    return { id, title, prompt, providerId: task.providerId, policy: task.policy,
      botId: task.botId === undefined ? undefined : required(task.botId, label + " 的角色", 128),
      model, effort: task.effort, fast: task.fast, dependsOn: task.dependsOn.map(key) };
  });
  const byId = new Map(tasks.map(t => [t.id, t]));
  if (byId.size !== tasks.length) throw new Error("任务标识重复");
  const visiting = new Set<string>(), finished = new Set<string>();
  function visit(id: string) {
    if (finished.has(id)) return;
    const task = byId.get(id);
    if (!task) throw new Error("依赖的任务已不存在，请重新选择");
    if (visiting.has(id)) throw new Error("「" + task.title + "」存在循环依赖，请调整前置任务");
    visiting.add(id);
    task.dependsOn.forEach(visit);
    visiting.delete(id);
    finished.add(id);
  }
  tasks.forEach(t => visit(t.id));
  const summaryId = plan.summaryId === undefined ? undefined : key(plan.summaryId);
  if (summaryId) {
    const summary = byId.get(summaryId);
    if (tasks.length < 2 || !summary || summary.policy !== "plan_readonly" || summary.dependsOn.length !== tasks.length - 1)
      throw new Error("汇总任务必须只读并依赖全部其他任务");
  }
  return { requestId: key(plan.requestId), worktreeId: key(plan.worktreeId), title, goal, concurrency: plan.concurrency, summaryId, tasks };
}

export function dispatchOwner(task: DispatchTask) {
  const agent = agentNames[task.providerId];
  return task.botName ? task.botName + " · " + agent : agent;
}

export function dispatchModel(spec: Pick<DispatchTaskSpec, "model" | "effort" | "fast">) {
  return [spec.model, spec.effort, spec.fast ? "快速" : undefined].filter(Boolean).join(" · ");
}

export function unfinishedParents(run: TaskDispatch, task: DispatchTask) {
  return run.tasks.filter(t => task.dependsOn.includes(t.id) && t.state !== "succeeded");
}

export function dispatchAttempt(task: DispatchTask) {
  if (task.stoppedBeforeStart || task.state === "queued" || task.state === "blocked") return undefined;
  return task.attempts.at(-1);
}

export function dispatchStopNote(task: DispatchTask) {
  if (task.state !== "canceled") return "";
  const attempt = dispatchAttempt(task);
  if (!attempt) return "排队时取消，未创建新会话";
  if (!attempt.messageId) return attempt.worktreeId && attempt.branch ? "启动前取消，已保留独立工作树" : "启动前取消，未发送请求";
  return attempt.output ? "执行中停止，以下是部分输出" : "执行中停止，未返回文本";
}

/** Only compare recorded paths, never infer that overlapping branches conflict or merge cleanly. */
export function dispatchChanges(run: TaskDispatch) {
  const owners = new Map<string, number[]>();
  let partial = false, branches = 0;
  run.tasks.forEach((task, i) => {
    const attempt = dispatchAttempt(task);
    if (!attempt?.branch) return;
    branches++;
    const diff = attempt.diff;
    if (!diff || diff.error || diff.total > diff.files.length) partial = true;
    for (const path of diff?.files ?? []) {
      const indices = owners.get(path) ?? [];
      indices.push(i + 1);
      owners.set(path, indices);
    }
  });
  const overlaps = [...owners].filter(([, indices]) => indices.length > 1);
  return { branches, files: owners.size, partial, overlaps };
}

export function dispatchResults(run: TaskDispatch) {
  const rows = run.tasks.map((task, i) => ({ task, index: i + 1, summary: task.id === run.summaryId }));
  return rows.sort((a, b) => Number(b.summary) - Number(a.summary));
}

export function dispatchReport(run: TaskDispatch) {
  const c = dispatchCounts(run);
  const lines = [
    "# " + run.title, "", run.goal, "",
    [dispatchLabels[run.state], "完成 " + c.succeeded + "/" + c.total, "失败 " + c.failed,
      "受阻 " + c.blocked, "停止 " + c.canceled].join(" · "),
    "来源工作区 " + run.sourceName + (run.baseCommit ? " · 写入基准 " + run.baseCommit.slice(0, 12) + "（分支未自动合并）" : ""),
  ];
  if (run.interruptedAt) lines.push("运行时已中断，未自动重新派发。请先核对会话和改动。");
  const changes = dispatchChanges(run);
  if (changes.overlaps.length) lines.push("", "## 多个分支改动了同一路径，合并前请核对",
    ...changes.overlaps.map(([path, indices]) => "- " + path + " · 任务 " + indices.join("、")));
  if (changes.partial) lines.push("改动清单不完整，请在工作树中检查全部文件。");
  dispatchResults(run).forEach(({ task, index, summary }) => {
    const attempt = dispatchAttempt(task);
    const headers = [dispatchOwner(task), dispatchModel(attempt?.sessionId ? attempt : task), dispatchTaskLabels[task.state],
      task.attempts.length > 1 && "第 " + task.attempts.length + " 次"].filter(Boolean);
    lines.push("", "## " + (summary ? "汇总 · " : index + ". ") + task.title, headers.join(" · "));
    if (task.state === "canceled") lines.push(dispatchStopNote(task));
    if (task.state === "blocked" || task.state === "queued") {
      const waiting = unfinishedParents(run, task).map(t => t.title);
      if (waiting.length) lines.push("等待前置任务完成 · " + waiting.join("、"));
      return;
    }
    if (!attempt) return;
    if (attempt.branch) lines.push("独立分支 " + attempt.branch);
    const diff = attempt.diff;
    if (diff) lines.push(diff.error || ["改动 " + diff.total + " 个文件（+" + diff.additions + " / −" + diff.deletions + "）",
      diff.files.slice(0, 12).join("、") + (diff.total > 12 || diff.total > diff.files.length ? "…" : "")].filter(Boolean).join(" · "));
    if (attempt.error) lines.push(attempt.error);
    if (attempt.output) lines.push("", attempt.output);
  });
  return lines.join("\n");
}
