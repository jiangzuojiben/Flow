import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ArrowLeft, Bell, Check, CircleSlash, LoaderCircle, Users } from "lucide-react";
import type { DecisionGateRecord, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { flow, openChat, openRoom, report } from "./actions";
import { markRead, useActivity } from "./activity";
import { openNotice, useNoticeTarget } from "./notifications";
import { useDecisionDraft } from "./pendingDrafts";
import { AppMenu, navigation } from "./Sidebar";
import { AgentIcon, Avatar, IconButton, relativeTime } from "./ui";

const Plans = lazy(() => import("../components/plans/MultiPlanArena").then(m => ({ default: m.MultiPlanArena })));
const Workflows = lazy(() => import("../components/workflow/WorkflowStudio").then(m => ({ default: m.WorkflowStudio })));
const Team = lazy(() => import("../components/teamwork/TeamWorkHub").then(m => ({ default: m.TeamWorkHub })));

function Decision({ gate }: { gate: DecisionGateRecord }) {
  const card = useRef<HTMLElement>(null);
  const target = useNoticeTarget(s => s.target?.kind === "gate" && s.target.id === gate.id ? s.target : undefined);
  useEffect(() => {
    if (!target) return;
    const frame = requestAnimationFrame(() => {
      card.current?.focus({ preventScroll: true });
      card.current?.scrollIntoView({ block: "center" });
      useNoticeTarget.setState({ target: undefined });
    });
    return () => cancelAnimationFrame(frame);
  }, [target]);
  const [note, setNote] = useDecisionDraft(gate);
  const [busy, setBusy] = useState(false);
  const run = useFlowStore(s => gate.sourceType === "workflow"
    ? s.snapshot.workflowRuns.find(r => r.id === gate.sourceId) : undefined);
  const version = useFlowStore(s => run && s.snapshot.workflows.find(w => w.id === run.workflowId)?.version);
  const resolve = async (optionId: string) => {
    setBusy(true);
    try {
      await flow().dispatchCommand({ type: "gate.resolve", gateId: gate.id, optionId, note: note.trim() || undefined });
    } finally { setBusy(false); }
  };
  return <article className="decision" ref={card} tabIndex={-1}>
    <span className="row">
      <small>{gate.sourceType}{run?.workflowVersion && ` · v${run.workflowVersion}`}　{relativeTime(gate.createdAt)}</small>
      <span className="spacer"/>{gate.status === "needs_you" ? <Bell size={14}/> :
        gate.status === "canceled" ? <CircleSlash size={14}/> : <Check size={14}/>}
    </span>
    <h2>{gate.title}</h2><p>{gate.question}</p>
    {gate.status === "needs_you" && run?.workflowVersion && version && run.workflowVersion !== version && (
      <p>此决定用于启动时的 v{run.workflowVersion}，新运行将使用 v{version}。</p>
    )}
    {gate.evidenceSummary && <pre>{gate.evidenceSummary}</pre>}
    {gate.status === "needs_you" ? <>
      <textarea value={note} placeholder="添加决定说明（可选）" rows={2} onChange={e => setNote(e.target.value)}/>
      {gate.options.map(option =>
        <button key={option.id} disabled={busy} className="decision-option" onClick={() => report(resolve(option.id))}>
          <strong>{option.label}{option.recommended && " · 推荐"}</strong>
          {option.description && <span>{option.description}</span>}
        </button>)}
    </> : gate.status === "canceled" ? <p>已撤回</p> :
      <p>已处理　{gate.options.find(o => o.id === gate.resolution?.optionId)?.label}　{gate.resolution?.note}</p>}
  </article>;
}

function Inbox({ gates }: { gates: DecisionGateRecord[] }) {
  const snap = useFlowStore(s => s.snapshot);
  const unread = useActivity(s => s.unread);
  const pending = gates.filter(g => g.status === "needs_you");
  const count = pending.length + (snap.agentApprovals?.length ?? 0);
  const [filter, setFilter] = useState(count || !unread.length ? "pending" : "unread");
  const gateTarget = useNoticeTarget(s => s.target?.kind === "gate" ? s.target : undefined);
  useEffect(() => { if (gateTarget) setFilter("pending"); }, [gateTarget]);
  const approvals = filter === "unread" ? [] : snap.agentApprovals ?? [];
  const shown = filter === "pending" ? pending : filter === "all" ? gates : [];
  const chats = [...snap.agentSessions, ...snap.teamRooms].filter(s =>
    filter === "unread" ? unread.includes(s.id) : filter === "all")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return <div className="inbox">
    <div className="scope-tabs">
      <button aria-pressed={filter === "pending"} onClick={() => setFilter("pending")}>需要你{count ? " " + count : ""}</button>
      <button aria-pressed={filter === "unread"} onClick={() => setFilter("unread")}>未读{unread.length ? " " + unread.length : ""}</button>
      <button aria-pressed={filter === "all"} onClick={() => setFilter("all")}>全部</button>
      <span className="spacer"/>
      {!!unread.length && <button onClick={() => markRead()}>全部标为已读</button>}
    </div>
    {approvals.map(request => {
      const chat = snap.agentSessions.find(s => s.id === request.sessionId);
      if (!chat) return null;
      const project = snap.projects.find(p => p.id === chat.projectId);
      return <button key={request.id} className="activity-row" onClick={() => openNotice({
        kind: request.questions ? "question" : "approval", id: request.id, sessionId: chat.id, worktreeId: chat.worktreeId,
      })}>
        <AgentIcon id={chat.providerId} size={20}/>
        <span className="activity-caption">
          <strong className="truncate">{request.title}</strong>
          <span className="truncate">{chat.title}</span>
        </span>
        <small className="truncate">{project?.name}</small><time>{request.questions ? "等待回答" : "等待审批"}</time><Bell size={14}/>
      </button>;
    })}
    {shown.map(g => <Decision gate={g} key={g.id}/>)}
    {chats.map(chat => {
      const room = "topic" in chat;
      const bot = !room && snap.roleBots.find(b => b.id === chat.botId);
      const project = snap.projects.find(p => p.id === chat.projectId);
      const wt = snap.worktrees.find(w => w.id === chat.worktreeId);
      return <button key={chat.id} className="activity-row" onClick={() =>
        room ? openRoom(chat) : openChat(chat.worktreeId, chat.id)}>
        {room ? <Users size={20}/> : bot ? <Avatar bot={bot} size={26}/> : <AgentIcon id={chat.providerId} size={20}/>}
        <span className="activity-caption">
          <strong className="truncate">{room ? chat.name : chat.title}</strong>
          <span className="truncate">{room ? chat.deliverableSummary || chat.topic : chat.lastError || chat.lastMessage || "暂无消息"}</span>
        </span>
        <small className="truncate">{project?.name} · {wt?.branch}</small>
        <time>{relativeTime(chat.updatedAt)}</time>
        {unread.includes(chat.id) && <span className="message-dot" title="有未读消息"/>}
      </button>;
    })}
    {!shown.length && !chats.length && !approvals.length &&
      <div className="chat-empty"><div className="empty-icon"><Check/></div>
        <h2>{filter === "pending" ? "暂无待处理事项" : filter === "unread" ? "没有未读消息" : "暂无活动"}</h2>
      </div>}
  </div>;
}

export function Features({ wt }: { wt?: WorktreeRecord }) {
  const active = useFlowStore(s => s.activeNav);
  const snap = useFlowStore(s => s.snapshot);
  return <main className="panes"><section className="pane">
    <div className="tab-bar title-drag native-inset">
      <IconButton label="返回工作区" onClick={() => flow().setActiveNav("workspace")}><ArrowLeft/></IconButton>
      <strong>{navigation.find(item => item.key === active)?.label}</strong><div className="spacer"/>
      {wt && <span className="truncate feature-project">{wt.name}</span>}<AppMenu/>
    </div>
    <div className="surface feature-host">
      <Suspense fallback={<div className="chat-empty"><LoaderCircle className="animate-spin"/></div>}>
        {active === "inbox" ? <Inbox gates={snap.decisionGates}/> :
          !wt ? <div className="empty-note">请先添加项目</div> :
          active === "plans" ? <Plans key={wt.id} worktree={wt} plans={snap.plans} installedAgents={snap.installedAgents}/> :
          active === "workflows" ? <Workflows key={wt.id} worktree={wt} workflows={snap.workflows}
            workflowRuns={snap.workflowRuns} decisionGates={snap.decisionGates}/> :
          <Team key={wt.id} worktree={wt} roleBots={snap.roleBots} teamPipelines={snap.teamPipelines}
            teamRooms={snap.teamRooms}/>}
      </Suspense>
    </div>
  </section></main>;
}
