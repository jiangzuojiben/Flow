import { useState } from "react";
import { ANTIGRAVITY_EFFORTS, canLaunch, supportsEffort } from "@flow/shared";
import type {
  AgentCliHealth, AgentProviderId, TeamMemberRecord, TeamTicketRecord, TicketAgentSpec, TicketPriority, TicketStatus, WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { desk, flow, notice, openChat, report, show } from "../../workbench/actions";
import { preparePreview } from "../../workbench/BrowserTab";
import { useBuffers } from "../../workbench/desk";
import { projectTintColor } from "../../workbench/Features";
import { effortNames, providerNames, splitTab } from "../../workbench/tabs";
import { AgentIcon, Avatar } from "../../workbench/ui";
import { isAssignedTo } from "./TeamHubDialog";
import { textLogs } from "./TicketAttachments";
import { useTicketReview } from "./TicketReview";
import { useAgentModels } from "../../workbench/useAgentModels";

export const STATUS_LABELS: Record<TicketStatus, string> = {
  open: "待认领",
  in_progress: "开发中",
  in_review: "待验收",
  done: "已完成",
};

export const STATUS_KEYS: TicketStatus[] = ["open", "in_progress", "in_review", "done"];
export const PRIORITIES: TicketPriority[] = ["P0", "P1", "P2", "P3"];

export function isMineTicket(assignee: string | undefined, self?: TeamMemberRecord): boolean {
  const trimmed = assignee?.trim();
  if (!trimmed) return true;
  return isAssignedTo(trimmed, self);
}

export function ticketKey(item: { projectId: string; id: string }) {
  return `${item.projectId}:${item.id}`;
}

export function worktreeForProject(projectId: string, preferred?: WorktreeRecord): WorktreeRecord | undefined {
  if (preferred && preferred.projectId === projectId && preferred.status !== "archived") {
    return preferred;
  }
  const wts = flow().snapshot.worktrees.filter(w => w.projectId === projectId && w.status !== "archived");
  return wts.find(w => w.isMainCheckout) ?? wts[0];
}

export function ticketBrief(ticket: TeamTicketRecord) {
  return [
    `[${ticket.id} · ${ticket.priority}] ${ticket.title}`,
    ticket.useCase,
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
  const localCheckout = worktrees.some(w => w.id === ticket.worktreeId && w.status !== "archived");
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
  const { session, worktree, ticket: claimed } = await flow().dispatchCommand({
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
  const text = ticketBrief(claimed) + await textLogs(claimed);
  openChat(worktree.id, session.id);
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
      const text = ticketBrief(item.ticket) + logs;
      if (!useBuffers.getState().prompts[item.session.id]) {
        useBuffers.getState().setPrompt(item.session.id, { text, attachments: [] });
      }
    }
  }

  return { claimed, failed };
}

export function enterTicket(ticket: TeamTicketRecord, fallbackWt?: WorktreeRecord, review = false) {
  const { snapshot } = flow();
  const worktrees = snapshot.worktrees.filter(w => w.projectId === ticket.projectId && w.status !== "archived");
  const matched = worktrees.find(w => w.id === ticket.worktreeId && (!ticket.branch || w.branch === ticket.branch))
    ?? worktrees.find(w => Boolean(ticket.branch) && w.branch === ticket.branch);
  const project = snapshot.projects.find(p => p.id === ticket.projectId);
  const folderFallback = project?.isGitRepo === false && !ticket.branch;
  if (!matched && !folderFallback) {
    if (!review) {
      return notice(ticket.branch
        ? `本机未检出分支 ${ticket.branch}，请先基于该分支新建工作区`
        : "本机没有此单的关联工作区");
    }
    if (ticket.uiVerify?.mode !== "split_preview") {
      if (!ticket.branch) return notice("本机没有此单的关联工作区");
      if (project?.isGitRepo) show({ type: "newWorktree", project, baseRef: ticket.branch });
      return notice(`请先检出单子分支 ${ticket.branch} 后再对比代码差异`);
    }
  }
  const wt = matched ?? worktreeForProject(ticket.projectId, fallbackWt);
  if (!wt) return notice("找不到该项目的工作区");
  const session = snapshot.agentSessions.find(s => s.worktreeId === wt.id && s.id === ticket.sessionId);
  if (session) openChat(wt.id, session.id);
  else flow().selectWorktree(wt.id);
  if (!review) return;

  useTicketReview.setState({ target: { wtId: wt.id, ticketId: ticket.id } });
  if (ticket.uiVerify?.mode === "split_preview") {
    const id = `browser:ticket:${wt.id}:${ticket.id}`;
    if (ticket.uiVerify.targetUrl) {
      try { preparePreview(id, ticket.uiVerify.targetUrl); }
      catch (err) { notice((err as Error).message); }
    }
    desk().configure({ rightOpen: false });
    desk().update(wt.id, layout => splitTab(layout, { kind: "browser", id }, "right"));
  } else {
    desk().showPanel("diff", false);
    void flow().refreshDiff(wt.id);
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

export function TicketAgentBadge({ spec }: { spec?: TicketAgentSpec }) {
  const bot = useFlowStore(s => spec?.botId ? s.snapshot.roleBots.find(b => b.id === spec.botId) : undefined);
  const agent = useFlowStore(s => spec ? s.snapshot.installedAgents.find(a => a.providerId === spec.providerId) : undefined);
  if (!spec) return null;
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
  value,
  onChange,
  disabled,
  compact,
}: {
  value?: TicketAgentSpec;
  onChange: (next: TicketAgentSpec | undefined) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const installedAgents = useFlowStore(s => s.snapshot.installedAgents);
  const roleBots = useFlowStore(s => s.snapshot.roleBots);
  const [manualModel, setManualModel] = useState(false);

  const chatAgents = installedAgents.filter(a => canLaunch(a, "chat") && a.providerId !== "mock");
  const mockAgent = installedAgents.find(a => a.providerId === "mock" && a.installed);
  const selectableAgents = chatAgents.length ? (mockAgent ? [...chatAgents, mockAgent] : chatAgents) : installedAgents.filter(a => a.installed);

  const activeBot = value?.botId ? roleBots.find(b => b.id === value.botId) : undefined;
  const selectValue = value
    ? (activeBot ? `bot:${activeBot.id}` : `agent:${value.providerId}`)
    : "";
  const missingAgent = value && !activeBot && !selectableAgents.some(a => a.providerId === value.providerId)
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

export function InlineAssigneeCell({ ticket, disabled }: { ticket: TeamTicketRecord; disabled?: boolean }) {
  const hub = useFlowStore(s => s.snapshot.teamHub);
  const members = hub.members;
  const mine = isAssignedTo(ticket.assignee, hub.self);
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const commit = async (next: string) => {
    const trimmed = next.trim();
    if (!trimmed || trimmed === (ticket.assignee ?? "")) {
      setEditing(null);
      return;
    }
    setSaving(true);
    try {
      await flow().dispatchCommand({
        type: "ticket.update",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        assignee: trimmed,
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
        aria-label={`${ticket.id} 负责人`}
        value={editing}
        disabled={saving}
        placeholder="输入负责人"
        onChange={e => setEditing(e.target.value)}
        onBlur={() => report(commit(editing))}
        onKeyDown={e => {
          if (e.key === "Enter") { e.preventDefault(); report(commit(editing)); }
          if (e.key === "Escape") { e.preventDefault(); setEditing(null); }
        }}
      />
    </div>;
  }

  const currentVal = ticket.assignee ?? "";
  const inRoster = members.some(m => isAssignedTo(currentVal, m));

  if (members.length > 0) {
    const selectVal = inRoster
      ? (() => {
          const matched = members.find(m => isAssignedTo(currentVal, m))!;
          const duplicate = members.some(n => n.id !== matched.id && n.name === matched.name);
          return duplicate ? "@" + matched.handle : matched.name;
        })()
      : currentVal ? "__custom__" : "";
    return <div className="inline-assignee-wrap" onClick={e => e.stopPropagation()}>
      <select
        aria-label={`${ticket.id} 负责人`}
        className="bitable-assignee-select"
        data-mine={mine}
        disabled={disabled || saving}
        value={selectVal}
        onChange={e => {
          const val = e.target.value;
          if (val === "__manual__") {
            setEditing(currentVal);
          } else if (val && val !== "__custom__") {
            report(commit(val));
          }
        }}
      >
        {!currentVal && <option value="">未指派</option>}
        {!inRoster && currentVal && <option value="__custom__">{currentVal}</option>}
        {members.map(m => {
          const duplicate = members.some(n => n.id !== m.id && n.name === m.name);
          const optionValue = duplicate ? "@" + m.handle : m.name;
          const label = duplicate ? `${m.name} · @${m.handle}` : m.name;
          return <option key={m.id} value={optionValue}>{m.online ? "● " : "○ "}{label}</option>;
        })}
        <option value="__manual__">手动改派…</option>
      </select>
    </div>;
  }

  return <button
    type="button"
    className="bitable-person-btn"
    data-mine={mine}
    disabled={disabled || saving}
    title="点击修改负责人"
    onClick={e => {
      e.stopPropagation();
      setEditing(currentVal);
    }}
  >
    <span className="person-avatar">{(currentVal || "?").slice(0, 1).toUpperCase()}</span>
    <span className="truncate">{currentVal || "未指派"}</span>
  </button>;
}
