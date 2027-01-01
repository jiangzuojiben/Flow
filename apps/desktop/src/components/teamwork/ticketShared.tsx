import { useState } from "react";
import { Bug, ListTodo, Sparkles, Users, Wand2 } from "lucide-react";
import {
  ANTIGRAVITY_EFFORTS, botsForProject, canLaunch, DEFAULT_FORMAL_TICKET_KIND, isBotVisibleInProject, isTicketKind, supportsEffort, TICKET_KINDS,
} from "@flow/shared";
import type {
  AgentCliHealth, AgentProviderId, LocalTempTicketRecord, TeamMemberRecord, TeamTicketRecord, TicketAgentSpec,
  TicketEpicRecord, TicketKind, TicketPriority, TicketStatus, WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { desk, flow, notice, openChat, report, show } from "../../workbench/actions";
import { useBuffers } from "../../workbench/desk";
import { projectTintColor } from "../../workbench/Features";
import { effortNames, providerNames } from "../../workbench/tabs";
import { AgentIcon, Avatar, IconButton } from "../../workbench/ui";
import { isAssignedTo } from "./TeamHubDialog";
import { textLogs } from "./TicketAttachments";
import { resolveDefaultTicketReviewStage, useTicketReview } from "./TicketReview";
import { openTicketSplitPreview } from "./TicketReviewStages";
import { useAgentModels } from "../../workbench/useAgentModels";

export const STATUS_LABELS: Record<TicketStatus, string> = {
  open: "待认领",
  in_progress: "开发中",
  in_review: "待验收",
  done: "已完成",
};

export const STATUS_KEYS: TicketStatus[] = ["open", "in_progress", "in_review", "done"];
export const PRIORITIES: TicketPriority[] = ["P0", "P1", "P2", "P3"];
export const TICKET_KIND_KEYS: readonly TicketKind[] = TICKET_KINDS;

export const TICKET_KIND_LABELS: Record<TicketKind, string> = {
  feature: "需求",
  bug: "缺陷",
  polish: "优化",
  task: "任务",
};

export const TICKET_KIND_KEYWORDS: Record<TicketKind, readonly string[]> = {
  feature: ["feature", "feat", "req", "requirement", "story", "需求", "新需求", "功能", "新功能"],
  bug: ["bug", "defect", "fix", "bugfix", "issue", "error", "缺陷", "故障", "问题", "报错"],
  polish: ["polish", "optimize", "optimization", "opt", "perf", "improve", "improvement", "refactor", "enhance", "enhancement", "ux", "优化", "改进", "体验", "体验优化", "性能", "重构"],
  task: ["task", "chore", "ops", "doc", "docs", "test", "infra", "任务", "杂项", "事项", "工程", "工单"],
};

export function resolveTicketKind(kind?: TicketKind, fallback: TicketKind = DEFAULT_FORMAL_TICKET_KIND): TicketKind {
  return isTicketKind(kind) ? kind : fallback;
}

export function normalizeTicketKindAlias(raw: unknown): TicketKind | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const key = raw.trim().toLowerCase();
  if (isTicketKind(key)) return key;
  for (const kind of TICKET_KIND_KEYS) {
    if (TICKET_KIND_KEYWORDS[kind].includes(key)) return kind;
  }
  return undefined;
}

export function resolveTicketReporter(
  ticket: Pick<TeamTicketRecord, "reporter" | "linkedTempRef">,
  epic?: Pick<TicketEpicRecord, "createdBy">,
): string {
  return ticket.reporter?.trim()
    || ticket.linkedTempRef?.reporter?.trim()
    || epic?.createdBy?.trim()
    || "";
}

export function resolveTicketReviewer(
  ticket: Pick<TeamTicketRecord, "reviewer" | "reporter" | "linkedTempRef">,
  epic?: Pick<TicketEpicRecord, "createdBy">,
): string {
  return ticket.reviewer?.trim()
    || resolveTicketReporter(ticket, epic);
}

function TicketKindIcon({ kind, size = 11 }: { kind: TicketKind; size?: number }) {
  switch (kind) {
    case "bug": return <Bug size={size}/>;
    case "polish": return <Wand2 size={size}/>;
    case "task": return <ListTodo size={size}/>;
    case "feature":
    default: return <Sparkles size={size}/>;
  }
}

export function TicketKindBadge({
  kind,
  fallback = DEFAULT_FORMAL_TICKET_KIND,
  compact,
  active,
  title,
  onClick,
}: {
  kind?: TicketKind;
  fallback?: TicketKind;
  compact?: boolean;
  active?: boolean;
  title?: string;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  const resolved = resolveTicketKind(kind, fallback);
  const label = TICKET_KIND_LABELS[resolved];
  const className =
    "ticket-kind-badge" +
    (compact ? " is-compact" : "") +
    (active ? " is-active" : "");
  if (onClick) {
    return <button
      type="button"
      className={className}
      data-kind={resolved}
      aria-pressed={Boolean(active)}
      title={title ?? `按类别「${label}」筛选`}
      onClick={onClick}
    >
      <TicketKindIcon kind={resolved} size={compact ? 10 : 11}/>
      <span>{label}</span>
    </button>;
  }
  return <span
    className={className}
    data-kind={resolved}
    title={title ?? `单子类别：${label}`}
  >
    <TicketKindIcon kind={resolved} size={compact ? 10 : 11}/>
    <span>{label}</span>
  </span>;
}

export function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[,，、\s]+/)) {
    const tag = part.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
  }
  return result;
}

export function isMineTicket(assignee: string | undefined, self?: TeamMemberRecord): boolean {
  const trimmed = assignee?.trim();
  if (!trimmed) return true;
  return isAssignedTo(trimmed, self);
}

export function ticketKey(item: { projectId: string; id: string }) {
  return `${item.projectId}:${item.id}`;
}

// Only the local project snapshot contains approved presets. Keep them out of editable draft state.
export function useProjectVerifyCommand(projectId: string) {
  return useFlowStore(s => s.snapshot.projects.find(p => p.id === projectId)?.defaultVerifyCommand?.trim() || undefined);
}

export function worktreeForProject(projectId: string, preferred?: WorktreeRecord): WorktreeRecord | undefined {
  if (preferred && preferred.projectId === projectId && preferred.status !== "archived") {
    return preferred;
  }
  const wts = flow().snapshot.worktrees.filter(w => w.projectId === projectId && w.status !== "archived");
  return wts.find(w => w.isMainCheckout) ?? wts[0];
}

export interface ResolvedLinkedDemoInfo {
  tempId: string;
  reporter: string;
  title?: string;
  summary?: string;
  remoteBranchRef?: string;
  displayBranch?: string;
  copyBranchName?: string;
  pushedRemote?: string;
  pushedBranch?: string;
  pushedCommit?: string;
  pushedAt?: string;
  localBranch?: string;
  isRemoteRetained: boolean;
  isLocalCleaned: boolean;
  localDemo?: LocalTempTicketRecord;
}

export function findLocalDemoForTicket(
  ticket: Pick<TeamTicketRecord, "projectId" | "id" | "createdAt" | "linkedTempRef">,
  localTempTickets: readonly LocalTempTicketRecord[],
): LocalTempTicketRecord | undefined {
  const tempId = ticket.linkedTempRef?.tempId;
  if (!tempId) return undefined;
  return localTempTickets.find(
    t =>
      t.projectId === ticket.projectId &&
      t.id === tempId &&
      (!t.linkedFormalTicketId || t.linkedFormalTicketId === ticket.id) &&
      (!t.linkedFormalCreatedAt || t.linkedFormalCreatedAt === ticket.createdAt),
  );
}

export function resolveLinkedDemoInfo(
  ticket: Pick<TeamTicketRecord, "linkedTempRef">,
  localDemo?: LocalTempTicketRecord,
): ResolvedLinkedDemoInfo | undefined {
  const ref = ticket.linkedTempRef;
  if (!ref) return undefined;
  const pushedRemote = ref.pushedRemote?.trim() || localDemo?.pushedRemote?.trim() || undefined;
  const pushedBranch = ref.pushedBranch?.trim() || localDemo?.pushedBranch?.trim() || undefined;
  const pushedCommit = ref.pushedCommit?.trim() || localDemo?.pushedCommit?.trim() || undefined;
  const pushedAt = ref.pushedAt?.trim() || localDemo?.pushedAt?.trim() || undefined;
  const localBranch = ref.branch?.trim() || localDemo?.branch?.trim() || undefined;
  const remoteBranchRef = pushedBranch
    ? (pushedRemote ? `${pushedRemote}/${pushedBranch}` : pushedBranch)
    : undefined;
  const displayBranch = remoteBranchRef || localBranch;
  const copyBranchName = pushedBranch || localBranch;
  const title = ref.title?.trim() || localDemo?.title?.trim() || undefined;
  const summary = ref.summary?.trim() || localDemo?.summary?.trim() || undefined;
  return {
    tempId: ref.tempId,
    reporter: ref.reporter?.trim() || "",
    title,
    summary,
    remoteBranchRef,
    displayBranch,
    copyBranchName,
    pushedRemote,
    pushedBranch,
    pushedCommit,
    pushedAt,
    localBranch,
    isRemoteRetained: Boolean(pushedBranch),
    isLocalCleaned: Boolean(localDemo?.cleanedUpAt),
    localDemo,
  };
}

export function formatLinkedDemoTooltip(demo: ResolvedLinkedDemoInfo): string {
  const summarySnippet = demo.summary
    ? (Array.from(demo.summary).length > 120 ? Array.from(demo.summary).slice(0, 120).join("") + "…" : demo.summary)
    : "";
  return [
    `关联 Demo 单：${demo.tempId}${demo.title ? ` · ${demo.title}` : ""}`,
    demo.reporter ? `发起人：${demo.reporter}` : "",
    demo.displayBranch
      ? `Demo 分支：${demo.displayBranch}${demo.isRemoteRetained ? "（已留存远端）" : ""}`
      : "Demo 分支：未关联分支",
    summarySnippet ? `说明：${summarySnippet}` : "",
  ].filter(Boolean).join("\n");
}

export function ticketBrief(ticket: TeamTicketRecord, localDemo?: LocalTempTicketRecord) {
  const kindLabel = TICKET_KIND_LABELS[resolveTicketKind(ticket.kind)];
  const demo = resolveLinkedDemoInfo(ticket, localDemo);
  const demoBranchDetail = demo?.remoteBranchRef
    ? demo.localBranch && demo.localBranch !== demo.pushedBranch
      ? `${demo.remoteBranchRef}（原本地分支：${demo.localBranch}）`
      : demo.remoteBranchRef
    : demo?.localBranch;
  const demoLines = demo
    ? [
        `关联 Demo 单：${demo.tempId}${demo.title ? ` · ${demo.title}` : ""}${demo.reporter ? `（发起人：${demo.reporter}）` : ""}`,
        demoBranchDetail
          ? `关联 Demo 分支：${demoBranchDetail}${demo.pushedCommit ? ` @ ${demo.pushedCommit.slice(0, 7)}` : ""}（请对照该 Demo 分支实现正式版替换）`
          : undefined,
        demo.summary ? `关联 Demo 说明：${demo.summary}` : undefined,
      ]
    : [];
  return [
    `[${ticket.id} · ${kindLabel} · ${ticket.priority}] ${ticket.title}`,
    ticket.useCase,
    ...demoLines,
    ticket.targetPaths?.length && "涉及文件：" + ticket.targetPaths.join("、"),
    ...ticket.acceptance.map(i => `- [${i.checked ? "x" : " "}] ${i.text}`),
    ticket.verifyCommand && "验收命令：" + ticket.verifyCommand,
    ticket.uiVerify?.baselineNote && "对比重点：" + ticket.uiVerify.baselineNote,
  ].filter(Boolean).join("\n");
}

export interface TicketClaimState {
  canStart: boolean;
  canClaim: boolean;
  waiting: string[];
  otherOwner: boolean;
  reason?: string;
}

export function getTicketClaimState(
  ticket: TeamTicketRecord,
  siblings: TeamTicketRecord[],
  hub: { paired?: boolean; self?: TeamMemberRecord },
  worktrees: WorktreeRecord[],
): TicketClaimState {
  const mine = isAssignedTo(ticket.assignee, hub.self);
  const localCheckout = worktrees.some(w => w.projectId === ticket.projectId && w.id === ticket.worktreeId && w.status !== "archived");
  const waiting = ticket.dependsOn.filter(dep => !siblings.some(s => s.id === dep && s.status === "done"));
  const canStart = ticket.status === "open" || (ticket.status === "in_progress" && mine && !localCheckout);
  const otherOwner = Boolean(hub.paired && !mine && ticket.assignee);
  const canClaim = canStart && waiting.length === 0 && !otherOwner;
  let reason: string | undefined;
  if (!canStart) {
    reason = ticket.status === "done"
      ? "单子已完成"
      : ticket.status === "in_review"
        ? "单子待验收"
        : "单子已在开发中";
  } else if (otherOwner) {
    reason = "请由指定负责人开工，或先改派";
  } else if (waiting.length) {
    reason = "请先完成前置单 " + waiting.join("、");
  }
  return { canStart, canClaim, waiting, otherOwner, reason };
}

export async function startTicket(ticket: TeamTicketRecord, fallbackWt?: WorktreeRecord) {
  const base = worktreeForProject(ticket.projectId, fallbackWt);
  if (!base) throw new Error("找不到该单子所属项目的工作区");
  const hasAssignedAgent = Boolean(ticket.agentSpec?.providerId);
  const fallbackDraft = hasAssignedAgent ? undefined : desk().createDraft(flow().snapshot);
  const { session, worktree, ticket: claimed, warning } = await flow().dispatchCommand({
    type: "ticket.claim",
    projectId: ticket.projectId,
    ticketId: ticket.id,
    baseWorktreeId: base.id,
    ...(hasAssignedAgent
      ? (ticket.agentSpec?.providerId === "codex" && ticket.agentSpec.fast ? { fast: true } : {})
      : {
          providerId: fallbackDraft!.providerId,
          ...(fallbackDraft!.providerId === "codex" && fallbackDraft!.fast ? { fast: true } : {}),
        }),
  });
  if (!session || !worktree) throw new Error("未能打开单子会话");
  const localDemo = findLocalDemoForTicket(claimed, flow().snapshot.localTempTickets);
  const text = ticketBrief(claimed, localDemo) + await textLogs(claimed);
  openChat(worktree.id, session.id);
  const requested = claimed.agentSpec?.providerId;
  if (warning) notice(warning);
  else if (requested && requested !== session.providerId) {
    notice(`单子指派了 ${providerNames[requested]}，当前会话使用 ${providerNames[session.providerId]}`);
  }
  const buffers = useBuffers.getState();
  if (!buffers.prompts[session.id]) buffers.setPrompt(session.id, { text, attachments: [] });
}

export interface BatchClaimResult {
  claimed: Array<{ ticket: TeamTicketRecord; worktree?: WorktreeRecord; session?: { id: string } }>;
  failed: Array<{ projectId: string; ticketId: string; reason: string }>;
}

export async function batchClaimTickets(
  tickets: TeamTicketRecord[],
  fallbackWt?: WorktreeRecord,
): Promise<BatchClaimResult> {
  const byProject = new Map<string, TeamTicketRecord[]>();
  for (const ticket of tickets) {
    const group = byProject.get(ticket.projectId);
    if (group) group.push(ticket);
    else byProject.set(ticket.projectId, [ticket]);
  }

  const fallbackDraft = desk().createDraft(flow().snapshot);
  const fallbackAgent = {
    providerId: fallbackDraft.providerId,
    ...(fallbackDraft.providerId === "codex" && fallbackDraft.fast ? { fast: true } : {}),
  };

  const claimed: BatchClaimResult["claimed"] = [];
  const failed: BatchClaimResult["failed"] = [];

  for (const [projectId, group] of byProject) {
    const base = worktreeForProject(projectId, fallbackWt);
    if (!base) {
      for (const ticket of group) {
        failed.push({ projectId, ticketId: ticket.id, reason: "找不到该单子所属项目的工作区" });
      }
      continue;
    }
    try {
      const result = await flow().dispatchCommand({
        type: "ticket.claim.batch",
        projectId,
        ticketIds: group.map(t => t.id),
        baseWorktreeId: base.id,
        ...fallbackAgent,
      });
      claimed.push(...result.claimed);
      for (const item of result.failed) {
        failed.push({ projectId, ticketId: item.ticketId, reason: item.reason });
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      for (const ticket of group) {
        failed.push({ projectId, ticketId: ticket.id, reason });
      }
    }
  }

  const buffers = useBuffers.getState();
  for (const item of claimed) {
    if (!item.session || !item.worktree) continue;
    desk().open(item.worktree.id, { kind: "session", id: item.session.id });
    if (!buffers.prompts[item.session.id]) {
      let logs = "";
      try { logs = await textLogs(item.ticket); } catch { /* ignore attachment read failure */ }
      const localDemo = findLocalDemoForTicket(item.ticket, flow().snapshot.localTempTickets);
      const text = ticketBrief(item.ticket, localDemo) + logs;
      if (!useBuffers.getState().prompts[item.session.id]) {
        useBuffers.getState().setPrompt(item.session.id, { text, attachments: [] });
      }
    }
  }

  return { claimed, failed };
}

export { openTicketSplitPreview };

export function enterTicket(ticket: TeamTicketRecord, fallbackWt?: WorktreeRecord, review = false) {
  const { snapshot } = flow();
  const worktrees = snapshot.worktrees.filter(w => w.projectId === ticket.projectId && w.status !== "archived");
  const matched = worktrees.find(w => w.id === ticket.worktreeId && (!ticket.branch || w.branch === ticket.branch))
    ?? worktrees.find(w => Boolean(ticket.branch) && w.branch === ticket.branch);
  const project = snapshot.projects.find(p => p.id === ticket.projectId);
  const folderFallback = project?.isGitRepo === false && !ticket.branch;
  const linkedReviewCount = snapshot.uiReviewItems?.filter(
    item => item.projectId === ticket.projectId && item.ticketId === ticket.id
  ).length ?? 0;
  const hasVisualReviews = linkedReviewCount > 0;
  if (!matched && !folderFallback) {
    if (!review) {
      return notice(ticket.branch
        ? `本机未检出分支 ${ticket.branch}，请先基于该分支新建工作区`
        : "本机没有此单的关联工作区");
    }
    if (ticket.uiVerify?.mode !== "split_preview" && !hasVisualReviews) {
      if (!ticket.branch) return notice("本机没有此单的关联工作区");
      if (project?.isGitRepo) show({ type: "newWorktree", project, baseRef: ticket.branch });
      return notice(`请先检出单子分支 ${ticket.branch} 后再验收该单子`);
    }
  }
  const wt = matched ?? worktreeForProject(ticket.projectId, fallbackWt);
  if (!wt) return notice("找不到该项目的工作区");
  const session = snapshot.agentSessions.find(s => s.worktreeId === wt.id && s.id === ticket.sessionId);
  if (session) openChat(wt.id, session.id);
  else flow().selectWorktree(wt.id);
  if (!review) return;

  // Smart default acceptance stage: visual first when visual artifacts/config exist,
  // otherwise focus Unit Acceptance for backend/logic tickets with verifyCommand.
  // Never force-open code diff inspector/tab, and never open a blank browser when targetUrl is missing.
  const defaultStage = resolveDefaultTicketReviewStage({
    ticket,
    linkedReviewCount,
    projectVisualVerifyCommand: project?.visualVerifyCommand,
  });
  desk().configure({ rightOpen: false });
  useTicketReview.setState({ target: { wtId: wt.id, ticketId: ticket.id, stage: defaultStage } });
  if (ticket.uiVerify?.mode === "split_preview" && ticket.uiVerify.targetUrl?.trim()) {
    openTicketSplitPreview(wt.id, ticket);
  }
}

export function ProjectBadge({ projectId }: { projectId: string }) {
  const project = useFlowStore(s => s.snapshot.projects.find(p => p.id === projectId));
  const name = project?.name ?? "未知项目";
  return <span className="ticket-project-badge" title={`所属项目：${name}`}
    style={{ "--proj-tint": projectTintColor(name) } as React.CSSProperties}>
    <span className="ticket-project-dot"/>
    <span className="truncate">{name}</span>
  </span>;
}

export function candidateEfforts(providerId: AgentProviderId, agent?: AgentCliHealth, modelId?: string, currentEffort?: string): string[] {
  if (!supportsEffort(providerId)) return [];
  const matched = agent?.models?.find(m => m.id === (modelId || agent.defaultModel));
  let base: string[] = [];
  if (providerId === "antigravity") {
    base = matched?.efforts ?? ANTIGRAVITY_EFFORTS;
  } else if (matched?.efforts?.length) {
    base = matched.efforts;
  } else {
    const observed = [...new Set(agent?.models?.flatMap(m => m.efforts) ?? [])];
    if (observed.length) base = observed;
    else if (providerId === "codex") base = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
    else if (providerId === "claude") base = ["low", "medium", "high", "max"];
    else base = ["low", "medium", "high", "xhigh"];
  }
  return currentEffort && !base.includes(currentEffort) ? [...base, currentEffort] : base;
}

export function TicketAgentBadge({ projectId, spec }: { projectId?: string; spec?: TicketAgentSpec }) {
  const bot = useFlowStore(s => spec?.botId ? s.snapshot.roleBots.find(b =>
    b.id === spec.botId && (projectId === undefined || isBotVisibleInProject(b, projectId))) : undefined);
  const agent = useFlowStore(s => spec ? s.snapshot.installedAgents.find(a => a.providerId === spec.providerId) : undefined);
  if (!spec) return null;
  if (projectId && spec.botId && !bot) {
    return <span className="ticket-agent-badge" title="请在单子详情中重新选择执行智能体">Bot 不可用</span>;
  }
  const providerLabel = providerNames[spec.providerId] ?? spec.providerId;
  const modelObj = spec.model ? agent?.models?.find(m => m.id === spec.model) : undefined;
  const modelShort = modelObj?.label || spec.model;
  const effortShort = spec.effort ? (effortNames[spec.effort] ?? spec.effort) : undefined;
  const isFast = spec.providerId === "codex" && Boolean(spec.fast);
  const text = bot
    ? [bot.name, spec.model && spec.model !== bot.model ? modelShort : undefined, effortShort].filter(Boolean).join(" · ")
    : [modelShort ? `${providerLabel} · ${modelShort}` : providerLabel, effortShort].filter(Boolean).join(" · ");
  const tooltip = [
    `执行指派：${providerLabel}`,
    bot && `Bot：${bot.name}`,
    spec.model && `模型：${spec.model}`,
    spec.effort && `推理强度：${effortShort} (${spec.effort})`,
    isFast && "服务层：⚡Speed (Codex Fast 2x)",
  ].filter(Boolean).join(" · ");
  return <span className={"ticket-agent-badge" + (isFast ? " has-fast" : "")} title={tooltip}>
    {bot ? <Avatar bot={bot} size={13}/> : <AgentIcon id={spec.providerId} size={11}/>}
    <span className="truncate">{text}</span>
    {isFast && <span className="ticket-agent-fast">· ⚡Speed</span>}
  </span>;
}

export function TicketAgentField({
  projectId,
  value: assigned,
  onChange,
  disabled,
  compact,
}: {
  projectId: string;
  value?: TicketAgentSpec;
  onChange: (next: TicketAgentSpec | undefined) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const installedAgents = useFlowStore(s => s.snapshot.installedAgents);
  const roleBots = botsForProject(useFlowStore(s => s.snapshot.roleBots), projectId);
  const [manualModel, setManualModel] = useState(false);

  const chatAgents = installedAgents.filter(a => canLaunch(a, "chat") && a.providerId !== "mock");
  const mockAgent = installedAgents.find(a => a.providerId === "mock" && a.installed);
  const selectableAgents = chatAgents.length ? (mockAgent ? [...chatAgents, mockAgent] : chatAgents) : installedAgents.filter(a => a.installed);

  const activeBot = assigned?.botId ? roleBots.find(b => b.id === assigned.botId) : undefined;
  const value = assigned?.botId && !activeBot ? undefined : assigned;
  const selectValue = value
    ? (activeBot ? `bot:${activeBot.id}` : `agent:${value.providerId}`)
    : (assigned ? "unavailable" : "");
  const missingAgent = value && !value.botId && !selectableAgents.some(a => a.providerId === value.providerId)
    ? value.providerId
    : undefined;

  const currentAgent = value ? installedAgents.find(a => a.providerId === value.providerId) : undefined;
  useAgentModels(currentAgent);
  const knownModels = currentAgent?.models ?? [];
  const modelInList = !value?.model || knownModels.some(m => m.id === value.model);
  const showCustomInput = Boolean(value) && (manualModel || !knownModels.length || !modelInList);
  const efforts = value ? candidateEfforts(value.providerId, currentAgent, value.model, value.effort) : [];

  return <div className={"ticket-agent-field" + (compact ? " is-compact" : "")} onClick={e => e.stopPropagation()}>
    <select
      aria-label="执行智能体"
      disabled={disabled}
      value={selectValue}
      onChange={e => {
        const next = e.target.value;
        setManualModel(false);
        if (!next) {
          onChange(undefined);
          return;
        }
        if (next.startsWith("bot:")) {
          const bot = roleBots.find(b => b.id === next.slice(4));
          if (bot) {
            onChange({
              providerId: bot.providerId,
              ...(bot.model ? { model: bot.model } : {}),
              ...(bot.effort ? { effort: bot.effort } : {}),
              botId: bot.id,
            });
          }
          return;
        }
        if (next.startsWith("agent:")) {
          const providerId = next.slice(6) as AgentProviderId;
          onChange({ providerId });
        }
      }}
    >
      <option value="">跟随默认智能体</option>
      {assigned && !value && <option value="unavailable" disabled>此项目不可用，请重新选择 Bot</option>}
      <optgroup label="执行智能体">
        {selectableAgents.map(a => (
          <option key={a.providerId} value={`agent:${a.providerId}`}>
            {providerNames[a.providerId] ?? a.displayName}
          </option>
        ))}
        {missingAgent && (
          <option value={`agent:${missingAgent}`}>
            {providerNames[missingAgent] ?? missingAgent}（本机未安装）
          </option>
        )}
      </optgroup>
      {roleBots.length > 0 && (
        <optgroup label="角色 Bot">
          {roleBots.map(b => (
            <option key={b.id} value={`bot:${b.id}`}>
              {b.name} · {providerNames[b.providerId]}
            </option>
          ))}
        </optgroup>
      )}
    </select>

    {value && value.providerId !== "mock" && (
      showCustomInput ? (
        <div className="ticket-agent-model-input">
          <input
            aria-label="执行模型"
            disabled={disabled}
            value={value.model ?? ""}
            maxLength={128}
            placeholder={currentAgent?.defaultModel ? `默认 (${currentAgent.defaultModel})，可填模型 ID` : "模型 ID（可选）"}
            onChange={e => {
              const m = e.target.value.trim();
              onChange({
                ...value,
                model: e.target.value ? m || undefined : undefined,
                effort: undefined,
              });
            }}
          />
          {knownModels.length > 0 && (
            <button
              type="button"
              className="ticket-agent-list-back"
              title="切换回模型列表"
              disabled={disabled}
              onClick={() => {
                setManualModel(false);
                if (value.model && !knownModels.some(m => m.id === value.model)) {
                  onChange({ ...value, model: undefined, effort: undefined });
                }
              }}
            >
              列表
            </button>
          )}
        </div>
      ) : (
        <select
          aria-label="执行模型"
          disabled={disabled}
          value={value.model ?? ""}
          onChange={e => {
            const v = e.target.value;
            if (v === "__custom__") {
              setManualModel(true);
              return;
            }
            const picked = knownModels.find(m => m.id === v);
            onChange({
              ...value,
              model: v || undefined,
              effort: picked?.defaultEffort,
            });
          }}
        >
          <option value="">
            默认模型{currentAgent?.defaultModel ? ` (${currentAgent.defaultModel})` : ""}
          </option>
          {knownModels.map(m => (
            <option key={m.id} value={m.id}>{m.label}</option>
          ))}
          <option value="__custom__">手动输入模型…</option>
        </select>
      )
    )}

    {value && value.providerId !== "mock" && efforts.length > 0 && (
      <select
        aria-label="推理强度"
        disabled={disabled}
        value={value.effort ?? ""}
        onChange={e => onChange({ ...value, effort: e.target.value || undefined })}
      >
        <option value="">默认推理</option>
        {efforts.map(ef => (
          <option key={ef} value={ef}>
            {effortNames[ef] ? `${effortNames[ef]} (${ef})` : ef}
          </option>
        ))}
      </select>
    )}

    {value && (value.providerId === "codex" || activeBot?.providerId === "codex") && (
      <button
        type="button"
        className="ticket-agent-fast-btn"
        disabled={disabled}
        aria-pressed={Boolean(value.fast)}
        title="开启/关闭 Codex Fast 极速模式 (2x Speed · 增加用量)"
        onClick={() => {
          const nextFast = !value.fast;
          const { fast: _prevFast, ...rest } = value;
          onChange(nextFast ? { ...rest, providerId: "codex", fast: true } : { ...rest, providerId: "codex" });
        }}
      >
        ⚡Speed
      </button>
    )}
  </div>;
}

export function TicketPersonField({
  label,
  value = "",
  onChange,
  required = false,
  disabled,
  placeholder,
}: {
  label: string;
  value?: string;
  onChange: (value: string) => void;
  required?: boolean;
  disabled?: boolean;
  placeholder?: string;
}) {
  const members = useFlowStore(s => s.snapshot.teamHub.members);
  const selfName = useFlowStore(s => s.snapshot.teamHub.self?.name);
  const [manual, setManual] = useState(false);
  const other = Boolean(value) && !members.some(m => isAssignedTo(value, m));
  const effectivePlaceholder = placeholder ?? (selfName ? `默认 ${selfName}` : `填写${label}`);

  if (!members.length || manual || other) {
    return <div className="ticket-row ticket-assignee">
      <input
        aria-label={label}
        required={required}
        disabled={disabled}
        placeholder={effectivePlaceholder}
        value={value}
        onChange={e => onChange(e.target.value)}
      />
      {!!members.length && (
        <IconButton label={`选择团队成员作为${label}`} disabled={disabled} onClick={() => { setManual(false); onChange(""); }}>
          <Users size={14}/>
        </IconButton>
      )}
    </div>;
  }

  return <select
    aria-label={label}
    required={required}
    disabled={disabled}
    value={value}
    onChange={e => {
      if (e.target.value === "__manual__") { setManual(true); onChange(""); }
      else onChange(e.target.value);
    }}
  >
    <option value="">{placeholder ?? (selfName ? `默认 ${selfName}` : `选择${label}`)}</option>
    {members.map(m => {
      const duplicate = members.some(n => n.id !== m.id && n.name === m.name);
      const optionLabel = duplicate ? `${m.name} · @${m.handle}` : m.name;
      return <option key={m.id} value={duplicate ? "@" + m.handle : isAssignedTo(value, m) ? value : m.name}>
        {m.online ? "● " : "○ "}{optionLabel}
      </option>;
    })}
    <option value="__manual__">手动填写…</option>
  </select>;
}

function InlinePersonCell({
  ticket,
  field,
  label,
  value,
  emptyLabel,
  titleHint,
  disabled,
}: {
  ticket: TeamTicketRecord;
  field: "assignee" | "reviewer";
  label: string;
  value: string;
  emptyLabel: string;
  titleHint?: string;
  disabled?: boolean;
}) {
  const hub = useFlowStore(s => s.snapshot.teamHub);
  const members = hub.members;
  const mine = isAssignedTo(value, hub.self);
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const commit = async (next: string) => {
    const trimmed = next.trim();
    const explicit = field === "assignee" ? (ticket.assignee ?? "") : (ticket.reviewer ?? "");
    if (!trimmed || trimmed === explicit || (trimmed === value && explicit === value)) {
      setEditing(null);
      return;
    }
    setSaving(true);
    try {
      await flow().dispatchCommand({
        type: "ticket.update",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        ...(field === "assignee" ? { assignee: trimmed } : { reviewer: trimmed }),
      });
      setEditing(null);
    } finally {
      setSaving(false);
    }
  };

  if (editing !== null) {
    return <div className="inline-assignee-edit" onClick={e => e.stopPropagation()}>
      <input
        autoFocus
        aria-label={`${ticket.id} ${label}`}
        value={editing}
        disabled={saving}
        placeholder={`输入${label}`}
        onChange={e => setEditing(e.target.value)}
        onBlur={() => report(commit(editing))}
        onKeyDown={e => {
          if (e.key === "Enter") { e.preventDefault(); report(commit(editing)); }
          if (e.key === "Escape") { e.preventDefault(); setEditing(null); }
        }}
      />
    </div>;
  }

  const inRoster = members.some(m => isAssignedTo(value, m));

  if (members.length > 0) {
    const selectVal = inRoster
      ? (() => {
          const matched = members.find(m => isAssignedTo(value, m))!;
          const duplicate = members.some(n => n.id !== matched.id && n.name === matched.name);
          return duplicate ? "@" + matched.handle : matched.name;
        })()
      : value ? "__custom__" : "";
    return <div className="inline-assignee-wrap" onClick={e => e.stopPropagation()}>
      <select
        aria-label={`${ticket.id} ${label}`}
        className="bitable-assignee-select"
        data-mine={mine}
        data-role={field}
        disabled={disabled || saving}
        title={titleHint}
        value={selectVal}
        onChange={e => {
          const val = e.target.value;
          if (val === "__manual__") {
            setEditing(value);
          } else if (val && val !== "__custom__") {
            report(commit(val));
          }
        }}
      >
        {!value && <option value="">{emptyLabel}</option>}
        {!inRoster && value && <option value="__custom__">{value}</option>}
        {members.map(m => {
          const duplicate = members.some(n => n.id !== m.id && n.name === m.name);
          const optionValue = duplicate ? "@" + m.handle : m.name;
          const optionLabel = duplicate ? `${m.name} · @${m.handle}` : m.name;
          return <option key={m.id} value={optionValue}>{m.online ? "● " : "○ "}{optionLabel}</option>;
        })}
        <option value="__manual__">手动改派…</option>
      </select>
    </div>;
  }

  return <button
    type="button"
    className="bitable-person-btn"
    data-mine={mine}
    data-role={field}
    disabled={disabled || saving}
    title={titleHint ?? `点击修改${label}`}
    onClick={e => {
      e.stopPropagation();
      setEditing(value);
    }}
  >
    <span className="person-avatar">{(value || "?").slice(0, 1).toUpperCase()}</span>
    <span className="truncate">{value || emptyLabel}</span>
  </button>;
}

export function InlineAssigneeCell({ ticket, disabled }: { ticket: TeamTicketRecord; disabled?: boolean }) {
  return <InlinePersonCell
    ticket={ticket}
    field="assignee"
    label="负责人"
    value={ticket.assignee ?? ""}
    emptyLabel="未指派"
    titleHint={ticket.assignee ? `负责人：${ticket.assignee}（点击改派）` : "点击指派负责人"}
    disabled={disabled}
  />;
}

export function InlineReviewerCell({
  ticket,
  epic,
  disabled,
}: {
  ticket: TeamTicketRecord;
  epic?: Pick<TicketEpicRecord, "createdBy">;
  disabled?: boolean;
}) {
  const resolved = resolveTicketReviewer(ticket, epic);
  const isFallback = !ticket.reviewer?.trim() && Boolean(resolved);
  const titleHint = resolved
    ? (isFallback ? `验收人：${resolved}（默认回退，点击改派）` : `验收人：${resolved}（点击改派）`)
    : "点击指派验收人";
  return <InlinePersonCell
    ticket={ticket}
    field="reviewer"
    label="验收人"
    value={resolved}
    emptyLabel="未指定"
    titleHint={titleHint}
    disabled={disabled}
  />;
}
