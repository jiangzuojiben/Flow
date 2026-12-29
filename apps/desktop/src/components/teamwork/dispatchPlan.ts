import {
  agentPermissions, canLaunch, dispatchLimits, normalizeDispatch, type AgentProviderId, type AppStateSnapshot,
  type DispatchPlan, type DispatchTaskSpec, type TaskDispatch, type TicketSplitProposal, type WorktreeRecord,
} from "@flow/shared";
import type { Overlay } from "../../workbench/actions";

export interface DispatchDraft {
  id: string;
  projectId: string;
  plan: DispatchPlan;
  origin?: string;
  splitSource?: Extract<Overlay, { type: "ticketSplit" }>;
  mergeSource?: Extract<Overlay, { type: "integration" }>;
  deliverySource?: Extract<Overlay, { type: "delivery" }>;
  starting?: boolean;
  error?: string;
}

export function taskSpec(title = "", prompt = "", providerId: AgentProviderId = "mock"): DispatchTaskSpec {
  return { id: crypto.randomUUID(), title, prompt, providerId, policy: "plan_readonly", dependsOn: [] };
}

export function newDispatch(wt: WorktreeRecord, tasks: DispatchTaskSpec[], title = "", goal = "", origin?: string): DispatchDraft {
  return { id: crypto.randomUUID(), projectId: wt.projectId, origin,
    plan: { requestId: crypto.randomUUID(), worktreeId: wt.id, title, goal, concurrency: 2, tasks } };
}

function reviewSpec(snap: AppStateSnapshot, botId: string, title: string, prompt: string) {
  const role = snap.roleBots.find(b => b.id === botId && b.policy === "plan_readonly");
  if (!role || !dispatchAgents(snap).some(a => a.providerId === role.providerId)) return taskSpec(title, prompt);
  return { ...taskSpec(title, prompt, role.providerId), botId };
}

export function reviewDraft(wt: WorktreeRecord, snap: AppStateSnapshot) {
  return withSummary(newDispatch(wt, [
    reviewSpec(snap, "bot-architect", "方案分析", "梳理相关代码与接口，给出改动建议及依据。"),
    reviewSpec(snap, "bot-qa", "风险与验证", "独立检查边界条件与回归风险，列出可验证的测试用例。"),
  ], "并行评审"), snap);
}

export function withSummary(draft: DispatchDraft, snap: AppStateSnapshot): DispatchDraft {
  const task = reviewSpec(snap, "bot-coordinator", "结论汇总", "对照前置任务的实际结果，合并一致结论，列出分歧、未验证项和建议下一步。分开标明事实与推测。");
  const tasks = draft.plan.tasks;
  // Keep an all-Mock exercise offline. Never introduce another provider only
  // to summarize, as that would share all of the upstream answers with it.
  const providers = tasks.filter(t => agentPermissions(t.providerId, "chat").includes("plan_readonly")).map(t => t.providerId);
  const providerId = providers.find(p => p !== "mock") ?? "mock";
  const summary = task.providerId === providerId ? task : taskSpec(task.title, task.prompt, providerId);
  return { ...draft, plan: { ...draft.plan, summaryId: summary.id, tasks: [...tasks, { ...summary, dependsOn: tasks.map(t => t.id) }] } };
}

export function dispatchPreviewModel(task: DispatchTaskSpec, snap: AppStateSnapshot) {
  const profile = snap.agentSettings?.profiles[task.providerId];
  const agent = snap.installedAgents.find(a => a.providerId === task.providerId);
  const bot = snap.roleBots.find(b => b.id === task.botId);
  const model = task.model ?? bot?.model ?? profile?.model;
  const effort = task.effort ?? (model === profile?.model ? profile?.effort : undefined);
  const fast = task.providerId === "codex" && (task.fast ?? agent?.defaultFast);
  return { model, effort, fast };
}

export function replaceTasks(draft: DispatchDraft, next: DispatchTaskSpec[]): DispatchDraft {
  const summary = next.find(t => t.id === draft.plan.summaryId);
  const ids = new Set(next.filter(t => t !== summary).map(t => t.id));
  const tasks = next.filter(t => t !== summary).map(t => ({ ...t, dependsOn: t.dependsOn.filter(id => ids.has(id)) }));
  if (summary) tasks.push({ ...summary, dependsOn: [...ids], policy: "plan_readonly" });
  return { ...draft, plan: { ...draft.plan, summaryId: summary?.id, tasks } };
}

export function duplicateDispatch(run: TaskDispatch, wt: WorktreeRecord) {
  const plan = normalizeDispatch({ ...run, requestId: crypto.randomUUID(), worktreeId: wt.id });
  return { ...newDispatch(wt, plan.tasks), plan, origin: "复用分派 · " + run.title };
}

// Preserve the proposal as an independent draft. Its assignees, status, and
// publication settings must never be interpreted as authorization to start.
export function splitDispatch(wt: WorktreeRecord, proposal: TicketSplitProposal, snap: AppStateSnapshot) {
  if (!proposal.tickets.length || proposal.tickets.length > dispatchLimits.tasks)
    throw new Error("分派支持 1 至 " + dispatchLimits.tasks + " 项子任务，请先调整草稿");
  const tasks = proposal.tickets.map(t => {
    const spec = t.agentSpec;
    const bot = spec?.botId && snap.roleBots.find(b => b.id === spec.botId);
    const prompt = [t.useCase, t.targetPaths?.length && "范围 · " + t.targetPaths.join("、"),
      ...t.acceptance.filter(Boolean).map(line => "验收 · " + line), t.verifyCommand && "验证 · " + t.verifyCommand,
      t.uiVerify?.mode === "split_preview" && "界面对比 · 分屏预览",
      t.uiVerify?.mode === "diff_panel" && "界面对比 · 差异面板",
      t.uiVerify?.baselineNote && "对比要点 · " + t.uiVerify.baselineNote]
      .filter(Boolean).join("\n");
    return { ...taskSpec(t.title, prompt, spec?.providerId), id: t.tempKey, dependsOn: [...t.dependsOn],
      botId: spec?.botId, model: spec?.model, effort: spec?.effort, fast: spec?.fast,
      policy: bot ? bot.policy : "plan_readonly" as const };
  });
  return newDispatch(wt, tasks, proposal.epicTitle, proposal.epicSummary, "来自 AI 拆单 · 独立草稿，未入池，未变更负责人");
}

export function dispatchAgents(snap: AppStateSnapshot) {
  return snap.installedAgents.filter(a => canLaunch(a, "chat") && agentPermissions(a.providerId, "chat").includes("plan_readonly"));
}

export function dispatchProblem(draft: DispatchDraft, snap: AppStateSnapshot): string | undefined {
  const { plan, projectId } = draft;
  try {
    normalizeDispatch(plan);
    const wt = snap.worktrees.find(w => w.id === plan.worktreeId && w.projectId === projectId && w.status !== "archived");
    if (!wt) return "来源工作区已不可用，请重新选择";
    const agents = dispatchAgents(snap);
    for (const task of plan.tasks) {
      if (!agents.some(a => a.providerId === task.providerId)) return "「" + task.title + "」的智能体不可用，请重新选择";
      if (task.botId && !snap.roleBots.some(b => b.id === task.botId && b.providerId === task.providerId && b.policy === task.policy))
        return "「" + task.title + "」的 Bot 已变更，请重新选择";
      if (task.policy === "worktree_write" && !snap.projects.find(p => p.id === projectId)?.isGitRepo)
        return "普通目录仅支持只读任务，请调整「" + task.title + "」的权限";
    }
  } catch (err) { return err instanceof Error ? err.message : String(err); }
}

export function dispatchElapsed(started: string, ended: string | undefined, now: number) {
  const seconds = Math.max(0, Math.floor(((ended ? Date.parse(ended) : now) - Date.parse(started)) / 1000));
  if (!seconds) return "< 1 秒";
  if (seconds < 60) return seconds + " 秒";
  if (seconds < 3600) return Math.floor(seconds / 60) + " 分 " + (seconds % 60) + " 秒";
  return Math.floor(seconds / 3600) + " 小时 " + Math.floor((seconds % 3600) / 60) + " 分";
}
