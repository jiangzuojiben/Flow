import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ArrowLeft, Bell, Check, ChevronDown, CircleSlash, FolderOpen, GitBranch, Layers, LoaderCircle, Plus, Users } from "lucide-react";
import type { DecisionGateRecord, WorktreeRecord } from "@flow/shared";
import { useFlowStore, useTicketScope, type NavSection } from "../store/useFlowStore";
import { addProject, flow, openChat, openRoom, report, show } from "./actions";
import { markRead, useActivity } from "./activity";
import { useDesk } from "./desk";
import { openNotice, useNoticeTarget } from "./notifications";
import { useDecisionDraft } from "./pendingDrafts";
import { sessionRequests } from "./sessionRequests";
import { requestTitle } from "./sessionRows";
import { AppMenu, navigation } from "./Sidebar";
import { worktreeName } from "./tabs";
import { Action, AgentIcon, Avatar, IconButton, Popup, relativeTime } from "./ui";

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
  const connected = useFlowStore(s => !!s.socketSnapshot);
  const agentTitles = useDesk(s => s.prefs.agentTitles);
  const unread = useActivity(s => s.unread);
  const pending = gates.filter(g => g.status === "needs_you");
  const count = pending.length + (snap.agentApprovals?.length ?? 0);
  const [filter, setFilter] = useState(count || !unread.length ? "pending" : "unread");
  const gateTarget = useNoticeTarget(s => s.target?.kind === "gate" ? s.target : undefined);
  useEffect(() => { if (gateTarget) setFilter("pending"); }, [gateTarget]);
  // TeamWork also opens this full-page inbox. Gates here have their own
  // detailed cards, including previously resolved and canceled decisions.
  const pendingFor = sessionRequests(snap);
  const approvals = filter === "unread" ? [] : snap.agentSessions.flatMap(chat => {
    const requests = pendingFor(chat).filter(r => !r.gate);
    return requests.length ? [{ chat, requests }] : [];
  });
  const waiting = new Set(approvals.map(a => a.chat.id));
  const shown = filter === "pending" ? pending : filter === "all" ? gates : [];
  const chats = [...snap.agentSessions, ...snap.teamRooms].filter(s =>
    filter === "unread" ? unread.includes(s.id) : filter === "all" && !waiting.has(s.id))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return <div className="inbox">
    <div className="scope-tabs">
      <button aria-pressed={filter === "pending"} onClick={() => setFilter("pending")}>需要你{count ? " " + count : ""}</button>
      <button aria-pressed={filter === "unread"} onClick={() => setFilter("unread")}>未读{unread.length ? " " + unread.length : ""}</button>
      <button aria-pressed={filter === "all"} onClick={() => setFilter("all")}>全部</button>
      <span className="spacer"/>
      {!!unread.length && <button onClick={() => markRead()}>全部标为已读</button>}
    </div>
    {approvals.map(({ chat, requests }) => {
      const project = snap.projects.find(p => p.id === chat.projectId);
      const wt = snap.worktrees.find(w => w.id === chat.worktreeId);
      const title = requestTitle(snap, chat, snap.roleBots.find(b => b.id === chat.botId), agentTitles);
      const label = requests.length > 1 ? requests.length + " 项待处理" : requests[0].status;
      const content = <>
        <AgentIcon id={chat.providerId} size={20}/>
        <span className="activity-caption">
          <strong className="truncate">{title}</strong>
          <span className="truncate">{requests[0].text}</span>
        </span>
        <small className="truncate">{wt && worktreeName(wt)} · {project?.name}</small><time>{label}</time><Bell size={14}/>
        {unread.includes(chat.id) && <span className="message-dot" aria-label="未读"/>}
      </>;
      return requests.length === 1
        ? <button key={chat.id} className="activity-row" disabled={!connected} onClick={() => openNotice(requests[0].target)}>{content}</button>
        : <Popup key={chat.id} label={title + " · " + label} className="activity-row" disabled={!connected} width={300} trigger={content}>
          {requests.map(({ target, status, text }, i) => <Action key={target.id} title={text}
            onClick={() => openNotice(target)}>{i + 1} · {status} · {text}</Action>)}
        </Popup>;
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

const PROJECT_TINTS = ["#4a3947", "#38354f", "#29483f", "#4e4034", "#364955", "#483955"];
export function projectTintColor(name: string) {
  return PROJECT_TINTS[[...name].reduce((n, c) => n + c.charCodeAt(0), 0) % PROJECT_TINTS.length];
}

function TopbarProjectSwitcher({ active, wt }: { active: NavSection; wt?: WorktreeRecord }) {
  const snap = useFlowStore(s => s.snapshot);
  const { scope, setScope } = useTicketScope();
  const isTeam = active === "teamwork";

  if (active === "inbox") {
    return wt ? <span className="truncate feature-project">{wt.name}</span> : null;
  }
  if (!snap.projects.length) {
    return <button type="button" className="feature-switcher-btn" onClick={() => report(addProject())}>
      <Plus size={13}/><span>添加项目</span>
    </button>;
  }

  const currentProject = wt ? snap.projects.find(p => p.id === wt.projectId) : snap.projects[0];
  const showingAll = isTeam && scope === "all";

  const trigger = showingAll ? <>
    <Layers size={13}/>
    <span className="truncate">全部项目 ({snap.projects.length})</span>
    <ChevronDown size={13}/>
  </> : <>
    {currentProject && <span className="project-id" style={{ backgroundColor: projectTintColor(currentProject.name) }}>
      {currentProject.name.slice(0, 2).toUpperCase()}
    </span>}
    <span className="truncate">
      {currentProject?.name ?? wt?.name ?? "选择项目"}
      {wt && !wt.isMainCheckout ? ` · ${worktreeName(wt)}` : ""}
    </span>
    <ChevronDown size={13}/>
  </>;

  return <Popup label="切换项目" align="end" width={264} className="feature-switcher-btn" trigger={trigger}>
    {isTeam && <>
      <div className="menu-title">单子视角</div>
      <Action icon={<Layers size={14}/>} checked={scope === "all"} hint={`${snap.teamTickets.length} 单`}
        onClick={() => setScope("all")}>
        全部项目（跨项目汇总）
      </Action>
      <hr/>
    </>}
    <div className="menu-title">切换项目</div>
    {snap.projects.map(project => {
      const wts = snap.worktrees.filter(w => w.projectId === project.id && w.status !== "archived");
      const mainWt = wts.find(w => w.isMainCheckout) ?? wts[0];
      if (!mainWt) return null;
      const inProj = (!isTeam || scope === "project") && wt?.projectId === project.id;
      const branches = wts.filter(w => w.id !== mainWt.id);
      return <div key={project.id}>
        <Action
          icon={<span className="project-id" style={{ backgroundColor: projectTintColor(project.name) }}>
            {project.name.slice(0, 2).toUpperCase()}
          </span>}
          hint={branches.length > 0 ? mainWt.branch : undefined}
          checked={inProj && (!branches.length || wt?.id === mainWt.id)}
          onClick={() => {
            if (isTeam) setScope("project");
            flow().selectWorktree(mainWt.id, false, true);
          }}>
          {project.name}
        </Action>
        {branches.map(b => <Action key={b.id}
          icon={<GitBranch size={13}/>}
          hint={b.branch !== worktreeName(b) ? b.branch : undefined}
          checked={inProj && wt?.id === b.id}
          onClick={() => {
            if (isTeam) setScope("project");
            flow().selectWorktree(b.id, false, true);
          }}>
          {"↳ " + worktreeName(b)}
        </Action>)}
      </div>;
    })}
    <hr/>
    <Action icon={<Plus size={14}/>} onClick={() => report(addProject())}>添加本地项目…</Action>
    {window.flowDesktop && <Action icon={<FolderOpen size={14}/>} onClick={() => show({ type: "import" })}>输入文件夹路径…</Action>}
  </Popup>;
}

export function Features({ wt }: { wt?: WorktreeRecord }) {
  const active = useFlowStore(s => s.activeNav);
  const snap = useFlowStore(s => s.snapshot);
  return <main className="panes"><section className="pane">
    <div className="tab-bar title-drag native-inset">
      <IconButton label="返回工作区" onClick={() => flow().setActiveNav("workspace")}><ArrowLeft/></IconButton>
      <strong>{navigation.find(item => item.key === active)?.label}</strong><div className="spacer"/>
      <TopbarProjectSwitcher active={active} wt={wt}/>
      <AppMenu/>
    </div>
    <div className="surface feature-host">
      <Suspense fallback={<div className="chat-empty"><LoaderCircle className="animate-spin"/></div>}>
        {active === "inbox" ? <Inbox gates={snap.decisionGates}/> :
          !wt ? <div className="empty-note">请先添加项目</div> :
          active === "plans" ? <Plans key={wt.id} worktree={wt} plans={snap.plans} installedAgents={snap.installedAgents}/> :
          active === "workflows" ? <Workflows key={wt.id} worktree={wt} workflows={snap.workflows}
            workflowRuns={snap.workflowRuns} decisionGates={snap.decisionGates}/> :
          <Team key={wt.projectId} worktree={wt} roleBots={snap.roleBots} teamPipelines={snap.teamPipelines}
            teamRooms={snap.teamRooms}/>}
      </Suspense>
    </div>
  </section></main>;
}
