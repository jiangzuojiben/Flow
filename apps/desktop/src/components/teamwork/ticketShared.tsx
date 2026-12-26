import { useState } from "react";
import type { TeamTicketRecord, TicketPriority, TicketStatus, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { desk, flow, notice, openChat, report, show } from "../../workbench/actions";
import { preparePreview } from "../../workbench/BrowserTab";
import { useBuffers } from "../../workbench/desk";
import { projectTintColor } from "../../workbench/Features";
import { splitTab } from "../../workbench/tabs";
import { isAssignedTo } from "./TeamHubDialog";
import { textLogs } from "./TicketAttachments";
import { useTicketReview } from "./TicketReview";

export const STATUS_LABELS: Record<TicketStatus, string> = {
  open: "待认领",
  in_progress: "开发中",
  in_review: "待验收",
  done: "已完成",
};

export const STATUS_KEYS: TicketStatus[] = ["open", "in_progress", "in_review", "done"];
export const PRIORITIES: TicketPriority[] = ["P0", "P1", "P2", "P3"];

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

export async function startTicket(ticket: TeamTicketRecord, fallbackWt?: WorktreeRecord) {
  const base = worktreeForProject(ticket.projectId, fallbackWt);
  if (!base) throw new Error("找不到该单子所属项目的工作区");
  const { session, worktree, ticket: claimed } = await flow().dispatchCommand({
    type: "ticket.claim",
    projectId: ticket.projectId,
    ticketId: ticket.id,
    baseWorktreeId: base.id,
    providerId: desk().createDraft(flow().snapshot).providerId,
  });
  if (!session || !worktree) throw new Error("未能打开单子会话");
  const text = ticketBrief(claimed) + await textLogs(claimed);
  openChat(worktree.id, session.id);
  const buffers = useBuffers.getState();
  if (!buffers.prompts[session.id]) buffers.setPrompt(session.id, { text, attachments: [] });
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
