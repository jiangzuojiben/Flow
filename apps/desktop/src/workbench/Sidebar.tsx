import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowLeft, ArrowRight, Bell, BellOff, BookOpen, CalendarClock, ChevronDown, ChevronRight, ChevronsDownUp, Flag,
  CircleDot, CodeXml, Copy, Crosshair, Ellipsis, EyeOff, FolderClosed, FolderOpen, FolderPlus, GitBranch, GitMerge, House, Layers,
  Kanban, List, LockKeyhole, MessageSquare, MessageSquarePlus, MessagesSquare, PanelLeft, Pencil, Pin, Play, Plus, RefreshCw, RotateCcw,
  Search, Settings, Sparkles, SquareTerminal, TestTubeDiagonal, Trash2, Users, X,
} from "lucide-react";
import type { ProjectRecord, RoleBotRecord, WorktreeRecord } from "@flow/shared";
import { SidebarToggleIcon } from "../assets/SidebarToggleIcon";
import { useFlowStore, useTicketScope, type NavSection } from "../store/useFlowStore";
import { botScopeLabel, botsForWorktree, useDesk } from "./desk";
import { shortcutLabel, shortcutTitle } from "./keybindings";
import { inputMethodActive } from "./inputMethod";
import { useActivity, openActivitySidebar, openWorkspacesSidebar } from "./activity";
import { ActivityInbox } from "./ActivityInbox";
import { flashHiddenProjectsReveal, flashWorktreeReveal, useRevealHighlight } from "./revealHighlight";
import { useMuteLabel, WorkspaceReminders } from "./WorkspaceReminders";
import { useWorkflowDrafts } from "./workflowDrafts";
import {
  addProject, assertSaved, botChat, copyText, createRoom, createWorktree, desk, flow, focusActiveSurface, keepFeatureNav, newAgent, newChat, newTerminal, openChat, openIntegration, openRoom, removeWorktree, report, scanProjectConfig, show, toggleWorkspacePin,
} from "./actions";
import {
  findProjectPreview, previewRestoreTargetLabel, previewSourceInfo, refreshMainPreview, startMainPreview, stopMainPreview,
} from "./mainPreview";
import { worktreeName, type DraftTab } from "./tabs";
import { formatRunningSummary, revealWorkspace, workspaceGroups, type WorkspaceGroup, type WorkspaceItem } from "./workspaceList";
import { FilterSummary, HiddenProjects, setProjectHidden, WorkspaceControls } from "./WorkspaceControls";
import { useWorkspaceSessions, WorkspaceSessionList, type SidebarSessions } from "./WorkspaceSessions";
import { ProjectEditor, ProjectGroups } from "./ProjectGroups";
import { StageMenu } from "./StageMenu";
import { Action, Avatar, IconButton, Popup, relativeTime, ResizeHandle } from "./ui";

export const navigation = [
  { key: "workspace", label: "工作区", icon: Layers },
  { key: "inbox", label: "活动", icon: Bell },
  { key: "plans", label: "任务 · 多方案评审", icon: List },
  { key: "workflows", label: "自动化 · 工作流", icon: CalendarClock },
  { key: "teamwork", label: "团队协作", icon: Users },
] as const;

export function AppMenu({ compact = false }: { compact?: boolean }) {
  const prefs = useDesk(s => s.prefs);
  return <Popup label="应用菜单" width={238} trigger={compact ? <PanelLeft/> : <Ellipsis/>}>
    <div className="menu-title">Flow</div>
    {!prefs.rail && <>
      {navigation.map(({ key, icon: Icon, label }) => <Action key={key} icon={<Icon/>}
        onClick={() => navigateTo(key)}>{label}</Action>)}
      <hr/>
    </>}
    <Action icon={<FolderOpen/>} onClick={() => report(addProject())}>添加项目</Action>
    {window.flowDesktop?.setupProject && <Action icon={<FolderPlus/>} onClick={() => show({ type: "projectSetup" })}>新建或克隆项目</Action>}
    {window.flowDesktop?.listOrcaProjects && <Action icon={<FolderClosed/>} onClick={() => show({ type: "orcaProjects" })}>从 Orca 添加项目</Action>}
    <Action icon={<GitBranch/>} shortcut="newWorkspace" onClick={() => createWorktree()}>新建工作区</Action>
    <Action icon={<Kanban/>} shortcut="workspaceBoard" onClick={() => show({ type: "workspaceBoard" })}>工作区看板</Action>
    <Action icon={<CircleDot/>} shortcut="newAgent" onClick={() => newAgent()}>新建智能体</Action>
    <Action icon={<MessageSquarePlus/>} onClick={() => newChat()}>新建聊天</Action>
    <Action icon={<SquareTerminal/>} shortcut="newTerminal" onClick={() => report(newTerminal())}>新建终端</Action>
    <hr/>
    <Action icon={<Search/>} shortcut="search" onClick={() => show({ type: "search" })}>搜索所有内容</Action>
    <Action icon={<PanelLeft/>} shortcut="toggleLeft" onClick={() => desk().configure({ leftOpen: !prefs.leftOpen })}>
      {prefs.leftOpen ? "隐藏" : "显示"}侧边栏
    </Action>
    <Action icon={<Layers/>} onClick={() => desk().configure({ rail: !prefs.rail })}>
      {prefs.rail ? "隐藏" : "显示"}导航栏
    </Action>
    <hr/>
    <Action icon={<Settings/>} shortcut="settings" onClick={() => show({ type: "settings" })}>设置</Action>
    <Action icon={<Sparkles/>} onClick={() => show({ type: "onboarding", replay: true })}>开始引导</Action>
    <Action shortcut="help" onClick={() => show({ type: "shortcuts" })}>键盘快捷键</Action>
  </Popup>;
}

export function SideHeader() {
  const back = useFlowStore(s => s.back.length);
  const forward = useFlowStore(s => s.forward.length);
  return <div className="side-header title-drag">
    <button className="flow-mark" title="Flow" aria-label="Flow 工作区" onClick={() => flow().setActiveNav("workspace")}>
      <svg viewBox="0 0 28 20" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="2.1">
        <path d="M2 15h5c6 0 6-10 12-10h6M6 18h4c6 0 6-10 12-10h1M5 11h2c5 0 5-9 11-9"/>
      </svg>
    </button>
    <AppMenu/>
    <IconButton label="切换侧边栏" shortcut="toggleLeft" onClick={() => desk().configure({ leftOpen: false })}>
      <SidebarToggleIcon side="left"/>
    </IconButton>
    <div className="spacer"/>
    <IconButton label="返回上一工作区" shortcut="back" disabled={!back} onClick={() => flow().navigate("back")}><ArrowLeft/></IconButton>
    <IconButton label="前进到下一工作区" shortcut="forward" disabled={!forward} onClick={() => flow().navigate("forward")}><ArrowRight/></IconButton>
  </div>;
}

function navigateTo(key: NavSection) {
  if (key === "workspace") {
    if (flow().activeNav === "workspace" && desk().prefs.sidebarBody === "workspaces") {
      desk().configure({ leftOpen: !desk().prefs.leftOpen });
    } else {
      openWorkspacesSidebar();
    }
    return;
  }
  if (key === "inbox") {
    if (flow().activeNav === "workspace" && desk().prefs.sidebarBody === "activity") {
      desk().configure({ leftOpen: !desk().prefs.leftOpen });
    } else {
      openActivitySidebar();
    }
    return;
  }
  flow().setActiveNav(key);
}

export function revealWorktree(wt: WorktreeRecord | undefined, focus = false, clear = false) {
  if (wt && desk().prefs.hiddenProjectIds.includes(wt.projectId) && !clear) {
    desk().configure({ leftOpen: true, sidebarBody: "workspaces" });
    requestAnimationFrame(() => {
      document.querySelector<HTMLButtonElement>(".hidden-projects")?.focus();
      flashHiddenProjectsReveal();
    });
    return;
  }
  desk().configure({
    ...revealWorkspace(flow().snapshot, desk().prefs, useActivity.getState().unread, wt?.id ?? null, clear),
    sidebarBody: "workspaces",
  });
  if (wt) scrollToWorktree(wt, focus, true);
}

export function scrollToWorktree(wt: WorktreeRecord, focus = false, highlight = false) {
  requestAnimationFrame(() => {
    const card = document.getElementById("wt-" + wt.id);
    const target = card?.querySelector<HTMLButtonElement>(".wt-top");
    const reduced = typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    (card ?? target)?.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
    if (highlight) flashWorktreeReveal(wt.id);
    if (focus) target?.focus({ preventScroll: true });
  });
}

export function Rail() {
  const hub = useFlowStore(s => s.snapshot.teamHub);
  const active = useFlowStore(s => s.activeNav);
  const sidebarBody = useDesk(s => s.prefs.sidebarBody);
  const leftOpen = useDesk(s => s.prefs.leftOpen);
  const unread = useActivity(s => s.unread.length);
  const pending = useFlowStore(s => s.snapshot.decisionGates.filter(g => g.status === "needs_you").length +
    (s.snapshot.agentApprovals?.length ?? 0));
  const selectedId = useFlowStore(s => s.selectedWorktreeId);
  const selectedWt = useFlowStore(s => s.snapshot.worktrees.find(w => w.id === selectedId));
  const revealUnavailable = !selectedWt ? "当前没有打开的工作区" : null;
  const activityLabel = pending + unread > 0
    ? `活动 · ${[pending && `${pending} 项待回应`, unread && `${unread} 条未读`].filter(Boolean).join(" · ")}`
    : "活动";
  const reveal = () => {
    if (!selectedWt) return;
    if (flow().activeNav !== "workspace") flow().setActiveNav("workspace");
    flow().selectWorktree(selectedWt.id);
    revealWorktree(selectedWt);
  };
  return <nav className="rail" aria-label="应用工具">
    {navigation.map(({ key, icon: Icon, label }) => {
      const pressed = key === "workspace"
        ? active === "workspace" && sidebarBody === "workspaces"
        : key === "inbox"
          ? (active === "workspace" && sidebarBody === "activity") || active === "inbox"
          : key === active;
      const expanded = (key === "workspace" || key === "inbox") ? (pressed && leftOpen) : undefined;
      return <IconButton
        key={key}
        label={key === "inbox" ? activityLabel : label}
        aria-pressed={pressed}
        aria-expanded={expanded}
        onClick={() => navigateTo(key)}
      >
        <Icon strokeWidth={1.7}/>
        {key === "inbox" && pending + unread > 0 && <span className="unread" aria-label={pending + " 项待回应，" + unread + " 条未读"}/>}
      </IconButton>;
    })}
    <Popup label="更多工具" trigger={<Ellipsis/>}>
      <Action icon={<FolderClosed/>} shortcut="files" onClick={() => { flow().setActiveNav("workspace"); desk().showPanel("files"); }}>资源管理器</Action>
      <Action icon={<GitBranch/>} shortcut="sourceControl" onClick={() => { flow().setActiveNav("workspace"); desk().showPanel("diff"); }}>源代码管理</Action>
      <Action icon={<MessagesSquare/>} shortcut="sessionCenter" onClick={() => show({ type: "sessionCenter" })}>会话中心</Action>
      <Action icon={<MessageSquare/>} onClick={() => show({ type: "search", scope: "chats" })}>会话历史</Action>
      <hr/>
      <Action onClick={() => desk().configure({ rail: false })}>隐藏导航栏</Action>
      <Action shortcut="help" onClick={() => show({ type: "shortcuts" })}>键盘快捷键</Action>
    </Popup>
    <div className="spacer"/>
    <IconButton label="工作区看板" shortcut="workspaceBoard" onClick={() => show({ type: "workspaceBoard" })}><Kanban/></IconButton>
    <IconButton
      label={revealUnavailable ? "显示当前项 · " + revealUnavailable : "显示当前项"}
      aria-disabled={revealUnavailable ? true : undefined}
      className={revealUnavailable ? "is-unavailable" : undefined}
      onClick={reveal}
    ><Crosshair/></IconButton>
    <IconButton label="团队服务器与成员" onClick={() => show({ type: "teamHub" })}>
      {hub.paired ? <Avatar index={hub.self?.avatarIndex} size={22}/> : <Users strokeWidth={1.7}/>}
    </IconButton>
    <IconButton label="Flow 设置" data-open-settings onMouseDown={e => e.preventDefault()}
      onClick={() => show({ type: "settings" })}><span className="account">F</span></IconButton>
  </nav>;
}

function BotRow({ bot }: { bot: RoleBotRecord }) {
  const unread = useActivity(s => s.unread);
  const wtId = useFlowStore(s => s.selectedWorktreeId);
  const sessions = useFlowStore(s => s.snapshot.agentSessions);
  const wtLayout = useDesk(s => s.layouts[wtId ?? ""]);
  const expanded = !useDesk(s => s.prefs.collapsed.includes(bot.id));
  const history = sessions.filter(s => s.botId === bot.id && s.worktreeId === wtId);
  const chat = history[0];
  const main = history.reduce<typeof chat | undefined>((first, s) => !first || s.createdAt < first.createdAt ? s : first, undefined);
  const drafts = wtLayout?.groups.flatMap(g => g.tabs).filter((t): t is DraftTab =>
    t.kind === "draft" && t.botId === bot.id) ?? [];
  const threads = [
    ...(main ? [main] : []), ...drafts, ...history.filter(s => s.id !== main?.id),
  ];
  const group = wtLayout?.groups[wtLayout.focused];
  const tab = group?.tabs.find(t => t.id === group.active);
  const ref = useRef<HTMLDivElement>(null);
  const running = history.some(s => s.status === "running");
  const toggle = () => desk().toggleCollapsed(bot.id);
  return <div className="item-container" ref={ref}
    onContextMenu={e => { e.preventDefault(); ref.current?.querySelector<HTMLButtonElement>(".row-menu")?.click(); }}>
    <div className="bot-row hover-row">
      <button className="bot-main" onClick={() => botChat(bot)} title={botScopeLabel(bot) + "\n" + bot.systemPrompt}>
        <Avatar bot={bot}/>
        <span className="col">
          <span className="row">
            <span className="truncate bot-name">{bot.name}</span>
            {bot.projectIds?.length ? bot.shareState === "shared"
              ? <Users size={12} aria-label={botScopeLabel(bot)}/>
              : <LockKeyhole size={12} aria-label={botScopeLabel(bot)}/> : null}
            {running && <span className="running-dot"/>}
            {!running && history.some(s => unread.includes(s.id)) && <span className="message-dot" title="有未读消息"/>}
            <time>{relativeTime(chat?.updatedAt ?? (!bot.isBuiltin ? bot.updatedAt : undefined))}</time>
          </span>
          <span className="truncate bot-preview">{chat?.lastMessage || bot.systemPrompt}</span>
        </span>
      </button>
      <div className="row-tools">
        {threads.length > 0 && <IconButton label={expanded ? "折叠聊天" : "展开聊天"} onClick={toggle}>
          {expanded ? <ChevronDown/> : <ChevronRight/>}
        </IconButton>}
        <Popup label={bot.name + " 的操作"} align="end" className="icon-btn row-menu" trigger={<Ellipsis/>}>
          <Action icon={<House/>} onClick={() => botChat(bot)}>主聊天</Action>
          <Action icon={<MessageSquarePlus/>} onClick={() => newChat(undefined, bot)}>新建聊天</Action>
          <Action icon={<Settings/>} onClick={() => show({ type: "bot", bot })}>Bot 设置</Action>
          {!bot.isBuiltin && <Action icon={<Trash2/>} danger onClick={() => show({
            type: "confirm", title: "删除 Bot？", accept: "删除 Bot", message: `将从 Flow 中删除“${bot.name}”。`,
            run: async () => { await flow().dispatchCommand({ type: "bot.delete", botId: bot.id }); },
          })}>删除 Bot</Action>}
        </Popup>
      </div>
    </div>
    {expanded && wtId && threads.map((thread, i) => {
      const draft = "kind" in thread;
      const title = thread.title && thread.title !== bot.name ? thread.title :
        draft ? "新聊天" : thread.lastMessage || "聊天";
      return <button key={thread.id} className={"bot-chat hover-row" + (tab?.id === thread.id ? " selected" : "")}
        onClick={() => {
          if (!draft) return openChat(wtId, thread.id);
          flow().selectWorktree(wtId);
          desk().open(wtId, thread);
        }}>
        {i === 0 ? <House size={12}/> : <MessageSquare size={12}/>}
        {unread.includes(thread.id) && <span className="message-dot" title="有未读消息"/>}
        <span className="truncate">{i === 0 ? "主聊天" : title}</span>
        <time>{draft ? "草稿" : relativeTime(thread.updatedAt)}</time>
      </button>;
    })}
  </div>;
}

function WorkspaceRow({ row, showProject, sessions }: { row: WorkspaceItem; showProject: boolean; sessions: SidebarSessions }) {
  const { wt, terminals, pinned } = row;
  const mute = useMuteLabel(wt.id);
  const selected = useFlowStore(s => !s.selectedGroupId && s.selectedWorktreeId === wt.id);
  const highlighted = useRevealHighlight(s => s.worktreeId === wt.id);
  const chats = sessions.byWorktree.get(wt.id);
  const expanded = !!chats && sessions.expanded.includes(wt.id);
  const listId = useId();
  const disclosure = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement>(null);
  const snap = useFlowStore(s => s.snapshot);
  const project = row.project;
  const activePreview = findProjectPreview(snap, wt.projectId);
  const previewSource = activePreview ? previewSourceInfo(snap, activePreview) : undefined;
  const restoreTarget = activePreview ? previewRestoreTargetLabel(activePreview) : "main";
  const isMainPreviewing = wt.isMainCheckout && Boolean(activePreview);
  const isPreviewSource = !wt.isMainCheckout && activePreview?.sourceWorktreeId === wt.id;
  const isSwitchingPreview = !wt.isMainCheckout && Boolean(activePreview && activePreview.sourceWorktreeId !== wt.id);
  const name = worktreeName(wt);
  const runningLabel = formatRunningSummary(row.runningCount, row.runningBreakdown);
  const browse = () => show({ type: "sessionCenter", worktreeId: wt.id });
  const ref = useRef<HTMLDivElement>(null);
  const expand = (opener: HTMLButtonElement, focus = false) => {
    returnFocus.current = opener;
    if (!expanded) sessions.toggle(wt.id);
    requestAnimationFrame(() => {
      const first = document.getElementById(listId)?.querySelector("button");
      if (!first || !opener.isConnected) return;
      if (focus && !first.disabled && document.activeElement === opener) first.focus();
      else first.scrollIntoView({ block: "nearest" });
    });
  };
  const selectRow = () => {
    const keep = keepFeatureNav();
    if (flow().activeNav === "teamwork") useTicketScope.getState().setScope("project");
    flow().selectWorktree(wt.id, false, keep);
    return keep;
  };
  const editRow = () => show({ type: "editWorktree", wt });
  const card = <div id={"wt-" + wt.id} ref={ref}
    data-reveal-highlight={highlighted ? "true" : undefined}
    className={"wt-card hover-row" + (selected ? " selected" : "") + (highlighted ? " reveal-highlight" : "") + (isMainPreviewing ? " is-previewing" : "")}
    onClick={e => {
      if (!(e.target instanceof Element) || !e.currentTarget.contains(e.target)) return;
      if (e.target.closest("button, a, input, select, textarea, .row-tools, .stage-menu")) return;
      selectRow();
    }}
    onContextMenu={e => { e.preventDefault(); ref.current?.querySelector<HTMLButtonElement>(".row-menu")?.click(); }}>
    <button type="button" className="wt-top" title={isMainPreviewing && previewSource
      ? `${name}\n主工程试玩中：${previewSource.label} (${previewSource.branch} @ ${previewSource.shortSha})\n${wt.path}`
      : `${name}\n${wt.branch}\n${wt.path}`} aria-current={selected ? "page" : undefined}
      data-worktree={wt.id} onKeyDown={event => {
        if (event.ctrlKey || event.metaKey || event.altKey || inputMethodActive(event.nativeEvent)) return;
        if (event.key === "Escape") { event.preventDefault(); focusActiveSurface(); return; }
        if (event.key === "F2") { event.preventDefault(); editRow(); return; }
        if (chats && event.key === "ArrowRight") { event.preventDefault(); expand(event.currentTarget, true); return; }
        if (expanded && event.key === "ArrowLeft") { event.preventDefault(); sessions.toggle(wt.id); return; }
        if (event.key === "Enter") {
          event.preventDefault();
          if (!selectRow()) requestAnimationFrame(focusActiveSurface);
          return;
        }
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const rows = Array.from(document.querySelectorAll<HTMLButtonElement>(".project-list .wt-top"));
        const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 :
          rows.indexOf(event.currentTarget) + (event.key === "ArrowDown" ? 1 : -1);
        rows[(next + rows.length) % rows.length]?.focus();
      }}
      onClick={e => { e.stopPropagation(); selectRow(); }}
      onDoubleClick={e => { e.stopPropagation(); editRow(); }}>
      <span className="truncate">{name}</span>
      {row.running && <span className="workspace-running" role="img" title={runningLabel} aria-label={runningLabel}
        data-count={row.runningCount}>
        <span className="ai-spinner" aria-hidden="true"/>
        {row.runningCount > 1 && <span className="workspace-running-count" aria-hidden="true">{row.runningCount}</span>}
      </span>}
      {!row.running && !row.pending && row.failed && (
        <span className="workspace-failed" role="img" title="有 AI 任务执行失败" aria-label="有 AI 任务执行失败"/>
      )}
      {wt.isMainCheckout && <House/>}
      {isMainPreviewing && previewSource && (
        <span className="main-preview-badge" title={`正在试玩 ${previewSource.label} (${previewSource.shortSha})`}>
          试玩中
        </span>
      )}
      {isPreviewSource && (
        <span className="main-preview-source-pill" title="当前正在主工程临时试玩此工作区">
          <Play size={9}/>主工程试玩源
        </span>
      )}
      {pinned && <Pin/>}
      {row.followUp && <Flag className="workspace-pending" aria-label="稍后跟进"/>}
      {mute && <BellOff aria-label={mute}><title>{mute}</title></BellOff>}
      {row.pending && <Bell className="workspace-pending" aria-label={row.requests.length + " 项待回应"}/>}
      {row.unread && <span className="message-dot" title="有未读消息"/>}
      <time>{relativeTime(row.activity ? new Date(row.activity).toISOString() : undefined)}</time>
    </button>
    {wt.comment && <button type="button" className="wt-comment truncate" title={wt.comment}
      onKeyDown={event => {
        if (event.ctrlKey || event.metaKey || event.altKey || inputMethodActive(event.nativeEvent)) return;
        if (event.key === "F2") { event.preventDefault(); editRow(); }
      }}
      onClick={e => { e.stopPropagation(); selectRow(); }}
      onDoubleClick={e => { e.stopPropagation(); editRow(); }}>{wt.comment}</button>}
    <div className="wt-meta">
      <StageMenu wt={wt} onChange={stage => report(flow().dispatchCommand({
        type: "worktree.update", worktreeId: wt.id, stage, expectedStage: wt.stage,
      }))}/>
      {showProject && <span className="workspace-project truncate" title={row.project.repoPath}>{row.project.name}</span>}
      {chats && <>
        <button type="button" className="tiny-agent wt-session-toggle" ref={disclosure}
          aria-expanded={expanded} aria-controls={expanded ? listId : undefined}
          aria-label={`${expanded ? "收起" : "展开"} ${name} 的会话 · ${chats.sessions} 会话 · ${chats.drafts} 草稿`}
          onKeyDown={e => {
            if (e.ctrlKey || e.metaKey || e.altKey || inputMethodActive(e.nativeEvent)) return;
            if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); expand(e.currentTarget, true); }
            if (expanded && (e.key === "ArrowLeft" || e.key === "Escape")) { e.preventDefault(); sessions.toggle(wt.id); }
          }}
          onClick={e => { e.stopPropagation(); expanded ? sessions.toggle(wt.id) : expand(e.currentTarget); }}
          onDoubleClick={e => e.stopPropagation()}>
          {expanded ? <ChevronDown size={12}/> : <ChevronRight size={12}/>}
          <span>{chats.sessions} 会话</span> · <span className={chats.drafts ? "wt-session-draft" : undefined}>{chats.drafts} 草稿</span>
        </button>
        <button type="button" className="wt-session-center" title="在会话中心查看此工作区的全部会话"
          aria-label={"查看 " + name + " 的全部会话"}
          onClick={e => { e.stopPropagation(); browse(); }}
          onDoubleClick={e => e.stopPropagation()}><MessagesSquare size={13}/></button>
      </>}
      {terminals.length > 0 && <button type="button" className="tiny-agent" title="显示终端"
        onClick={e => {
          e.stopPropagation();
          flow().selectWorktree(wt.id);
          desk().open(wt.id, { kind: "terminal", id: terminals[0].id });
        }}
        onDoubleClick={e => e.stopPropagation()}><SquareTerminal size={13}/>{terminals.length}</button>}
      {!chats && !terminals.length && <GitBranch size={12}/>}
      {!wt.isMainCheckout && name !== wt.branch && <span className="wt-branch truncate" title={wt.branch}>{wt.branch}</span>}
      <button type="button" className="spacer" aria-label={"选择 " + name} onClick={e => { e.stopPropagation(); selectRow(); }}/>
      <IconButton label="在此工作区新建聊天" className="quick-chat"
        onClick={e => { e.stopPropagation(); flow().selectWorktree(wt.id); newChat(); }}
        onDoubleClick={e => e.stopPropagation()}><Plus/></IconButton>
    </div>
    <div className="row-tools" onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>
      <Popup label={name + " 的工作区操作"} align="end" className="icon-btn row-menu" trigger={<Ellipsis/>}>
        <Action icon={<CircleDot/>} onClick={() => { flow().selectWorktree(wt.id); newAgent(); }}>新建智能体</Action>
        <Action icon={<MessageSquarePlus/>} onClick={() => { flow().selectWorktree(wt.id); newChat(); }}>新建聊天</Action>
        <Action icon={<SquareTerminal/>} onClick={() => { flow().selectWorktree(wt.id); report(newTerminal()); }}>新建终端</Action>
        <Action icon={<MessagesSquare/>} onClick={browse}>查看工作区会话</Action>
        {row.project.isGitRepo && <Action icon={<GitMerge/>} onClick={() => openIntegration(wt)}>工作树与合并</Action>}
        {row.project.isGitRepo && <Action icon={<TestTubeDiagonal/>} onClick={() => show({ type: "delivery", worktreeId: wt.id })}>测试与 PR</Action>}
        {!wt.isMainCheckout && project?.isGitRepo && <>
          <hr/>
          {isPreviewSource ? <>
            <Action icon={<RefreshCw/>} hint="当前试玩中" onClick={() => report(refreshMainPreview(wt.projectId))}>刷新主工程试玩</Action>
            <Action icon={<RotateCcw/>} onClick={() => report(stopMainPreview(wt.projectId))}>结束试玩 · 还原 {restoreTarget}</Action>
          </> : (
            <Action icon={<Play/>} hint={isSwitchingPreview ? "切换试玩" : undefined} onClick={() => report(startMainPreview(wt))}>在主工程试玩</Action>
          )}
        </>}
        {isMainPreviewing && activePreview && <>
          <hr/>
          <Action icon={<RefreshCw/>} disabled={!previewSource?.worktree} onClick={() => report(refreshMainPreview(wt.projectId))}>刷新试玩</Action>
          <Action icon={<RotateCcw/>} onClick={() => report(stopMainPreview(wt.projectId))}>结束试玩 · 还原 {restoreTarget}</Action>
        </>}
        <hr/>
        <Action icon={<Pencil/>} onClick={editRow}>编辑名称和备注</Action>
        <Action icon={<Pin/>} onClick={() => toggleWorkspacePin(wt.id)}>{pinned ? "取消置顶" : "置顶工作区"}</Action>
        <WorkspaceReminders id={wt.id} followUp={row.followUp} mute={mute}/>
        {showProject && <Action icon={<EyeOff/>} onClick={() => setProjectHidden(project.id, true)}>
          在侧栏隐藏项目 {project.name}
        </Action>}
        <Action icon={<Copy/>} onClick={() => copyText(wt.path)}>复制路径</Action>
        {window.flowDesktop?.openEditor && <Action icon={<CodeXml/>} onClick={() => show({
          type: "externalEditor", target: { projectId: wt.projectId, worktreeId: wt.id, path: wt.path },
        })}>用外部编辑器打开</Action>}
        {window.flowDesktop && <Action icon={<FolderOpen/>} onClick={() => report(window.flowDesktop!.openInExplorer(wt.path))}>在资源管理器中显示</Action>}
        {!wt.isMainCheckout && <><hr/><Action danger icon={<Trash2/>} shortcut="removeWorkspace"
          onClick={() => removeWorktree(wt)}>移除工作区</Action></>}
      </Popup>
    </div>
  </div>;
  return <div className="wt-entry">
    {card}
    {expanded && <WorkspaceSessionList id={listId} name={name} rows={chats.rows} onCollapse={() => {
      sessions.toggle(wt.id);
      (returnFocus.current?.isConnected ? returnFocus.current : disclosure.current)?.focus();
    }}/>}
  </div>;
}

function ProjectHeading({ project, expanded }: { project: ProjectRecord; expanded: boolean }) {
  const worktrees = () => flow().snapshot.worktrees.filter(w => w.projectId === project.id);
  const logical = useFlowStore(s => s.snapshot.flowProjects?.find(p => p.id === project.id));
  const [editing, setEditing] = useState(false);
  const toggle = () => desk().toggleCollapsed(project.id);
  const ref = useRef<HTMLDivElement>(null);
  const tint = [...project.name].reduce((n, c) => n + c.charCodeAt(0), 0) % 6;
  return (
    <div className="project-head hover-row" ref={ref}
      onContextMenu={e => { e.preventDefault(); ref.current?.querySelector<HTMLButtonElement>(".row-menu")?.click(); }}>
      <button aria-expanded={expanded} className="project-title" title={project.repoPath} onClick={toggle}>
        <span className="project-id" style={{ backgroundColor: ["#4a3947", "#38354f", "#29483f", "#4e4034", "#364955", "#483955"][tint] }}>
          {project.name.slice(0, 2).toUpperCase()}
        </span>
        <span className="truncate">{project.name}</span>
        {!expanded && <ChevronRight size={12}/>}
      </button>
      <div className="row-tools">
        <Popup className="icon-btn row-menu" label={project.name + " 的项目操作"} trigger={<Ellipsis/>} align="end">
          {logical && <Action icon={<Layers/>} onClick={() => setEditing(true)}>管理项目成员</Action>}
          <Action icon={<BookOpen/>} onClick={() => show({ type: "projectMemory", projectId: project.id })}>
            项目共享记忆{project.memoryRules?.length ? ` (${project.memoryRules.length})` : ""}
          </Action>
          <Action icon={<RefreshCw/>} onClick={() => report(scanProjectConfig(project).then(item =>
            show({ type: "projectConfigImport", pending: [item] })))}>
            重新扫描 .flow 配置
          </Action>
          <Action icon={<Copy/>} onClick={() => copyText(project.repoPath)}>复制路径</Action>
          <Action icon={<EyeOff/>} onClick={() => setProjectHidden(project.id, true)}>在侧栏隐藏项目</Action>
          {window.flowDesktop?.openEditor && <Action icon={<CodeXml/>} onClick={() => show({
            type: "externalEditor", target: { projectId: project.id, path: project.repoPath },
          })}>用外部编辑器打开</Action>}
          {window.flowDesktop && <Action icon={<FolderOpen/>} onClick={() => report(window.flowDesktop!.openInExplorer(project.repoPath))}>打开项目文件夹</Action>}
          <Action icon={<Trash2/>} danger onClick={() => show({
            type: "confirm", title: "移除项目？", accept: "移除项目",
            message: `将从 Flow 移除“${project.name}”及它的会话、计划和工作流。磁盘上的项目文件将保留。`,
            run: async () => {
              assertSaved(worktrees().map(w => w.id));
              const draft = Object.values(useWorkflowDrafts.getState().drafts).find(d => d.projectId === project.id);
              if (draft) throw new Error("请先保存或放弃工作流修改 · " + draft.name);
              await flow().dispatchCommand({ type: "project.remove", projectId: project.id });
            },
          })}>从 Flow 移除</Action>
        </Popup>
        <IconButton label={project.isGitRepo ? "为 " + project.name + " 创建新工作树" : "新建文件夹聊天"}
          onClick={() => {
            if (project.isGitRepo) return createWorktree(project);
            const first = worktrees()[0];
            if (first) { flow().selectWorktree(first.id); newChat(); }
          }}><Plus/></IconButton>
      </div>
      {editing && logical && <ProjectEditor initial={logical} close={() => setEditing(false)}/>}
    </div>
  );
}

function WorkspaceSection({ group, sessions }: { group: WorkspaceGroup; sessions: SidebarSessions }) {
  const { id, project, expanded, rows } = group;
  const logical = useFlowStore(s => s.snapshot.flowProjects?.find(p => p.id === project?.id && p.revision > 0));
  return <section className="project">
    {project ? <ProjectHeading project={project} expanded={expanded}/> : id !== "projects" &&
      <button className="project-head project-title workspace-status-heading hover-row" aria-expanded={expanded}
        onClick={() => desk().toggleCollapsed(id)}>
        {expanded ? <ChevronDown size={12}/> : <ChevronRight size={12}/>}
        {group.label} · {rows.length}
      </button>}
    {expanded && logical && <ProjectGroups project={logical} embedded/>}
    {expanded && <div className="worktrees">{rows.map(row =>
      <WorkspaceRow key={row.wt.id} row={row} showProject={!project} sessions={sessions}/>)}</div>}
  </section>;
}

export function Sidebar() {
  const snap = useFlowStore(s => s.snapshot);
  const unread = useActivity(s => s.unread);
  const wtId = useFlowStore(s => s.selectedWorktreeId);
  const layout = useDesk(s => s.layouts[wtId ?? ""]);
  const active = layout?.groups[layout.focused]?.active;
  const { collapsed, botsHeight, pinned, workspaceView, shortcuts, followUp, hiddenProjectIds, sidebarBody } = useDesk(s => s.prefs);
  const searchKeys = shortcutLabel("search", shortcuts, true);
  const [creating, setCreating] = useState(false);
  const visibleProjects = snap.projects.filter(p => !hiddenProjectIds.includes(p.id));
  const joint = snap.flowProjects?.filter(p => !snap.projects.some(root => root.id === p.id)) ?? [];
  const groups = useMemo(() => workspaceGroups(snap, { collapsed, pinned, workspaceView, followUp, hiddenProjectIds }, unread),
    [snap, collapsed, pinned, workspaceView, followUp, hiddenProjectIds, unread]);
  const sessions = useWorkspaceSessions(snap, unread, sidebarBody === "workspaces" && groups.some(group => group.expanded));
  const clear = () => revealWorktree(snap.worktrees.find(w => w.id === wtId), true, true);
  const [query, setQuery] = useState<string | null>(null);
  const botsRef = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick(n => n + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
  if (sidebarBody === "activity") {
    return <aside className="sidebar" aria-label="活动侧边栏">
      <ActivityInbox/>
    </aside>;
  }
  const botsOpen = !collapsed.includes("bots");
  const projectsOpen = !collapsed.includes("projects");
  const bots = botsForWorktree(snap, wtId)
    .filter(b => !query || b.name.toLowerCase().includes(query.toLowerCase()));
  const rooms = snap.teamRooms.filter(room => room.worktreeId === wtId && (!query || room.name.toLowerCase().includes(query.toLowerCase())));
  const resetBots = () => desk().configure({ botsHeight: undefined });
  return <aside className="sidebar" aria-label="项目侧边栏">
    <button className="search-button" title={shortcutTitle("搜索所有内容", "search", shortcuts)} onClick={() => show({ type: "search" })}>
      <Search/><span>搜索</span>{searchKeys && <kbd>{searchKeys}</kbd>}
    </button>
    <div className="side-sections" ref={list}>
      <section className={"bots-section" + (!botsOpen ? " folded" : "")} ref={botsRef}
        style={{ maxHeight: !botsOpen ? 42 : !projectsOpen ? "100%" : botsHeight ? `min(${botsHeight}px, 100% - 86px)` : "40%" }}>
        <div className="section-heading">
          <button className="collapse-heading" aria-expanded={botsOpen} onClick={() => desk().toggleCollapsed("bots")}>
            Bots {!botsOpen && <ChevronRight/>}
          </button>
          <IconButton label="搜索 bots" onClick={() => {
            if (!botsOpen) desk().toggleCollapsed("bots");
            setQuery(q => q === null ? "" : null);
          }}><Search/></IconButton>
          <Popup label="新建 Bot 或群聊" align="end" trigger={<Plus/>}>
            <Action icon={<CircleDot/>} onClick={() => show({ type: "bot" })}>新建 Bot</Action>
            <Action icon={<Users/>} onClick={createRoom}>新建群聊</Action>
            <Action icon={<MessageSquare/>} onClick={() => flow().setActiveNav("teamwork")}>管理团队</Action>
          </Popup>
        </div>
        {botsOpen && <>
          {query !== null && <div className="filter-input">
            <Search size={14}/><input autoFocus aria-label="筛选 Bots" placeholder="搜索 bots" value={query}
              onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === "Escape") setQuery(null); }}/>
            <IconButton label="取消搜索" onClick={() => setQuery(null)}><X/></IconButton>
          </div>}
          <div className="side-scroll bot-list">
            {rooms.map(room => <div key={room.id} className={"bot-row hover-row" + (active === room.id ? " selected" : "")}>
              <button className="bot-main" onClick={() => openRoom(room)}>
                <span className="room-icon"><Users size={18}/></span>
                <span className="col">
                  <span className="row">
                    <span className="truncate bot-name">{room.name}</span>
                    {room.status === "running" && <span className="running-dot"/>}
                    {unread.includes(room.id) && <span className="message-dot" title="有未读消息"/>}
                    <time>{relativeTime(room.updatedAt)}</time>
                  </span>
                  <span className="truncate bot-preview">{room.deliverableSummary || room.topic}</span>
                </span>
              </button>
            </div>)}
            {bots.map(bot => <BotRow key={bot.id} bot={bot}/>)}
            {!bots.length && !rooms.length && <p className="empty-note">{query ? "没有匹配的 Bot 或群聊" : "点击 + 创建 Bot"}</p>}
          </div>
        </>}
      </section>
      <div className="side-divider">
        {botsOpen && projectsOpen && <ResizeHandle axis="y" label="调整 Bots 高度"
          size={() => botsRef.current?.offsetHeight ?? 0}
          onSize={size => desk().configure({ botsHeight: Math.max(88, Math.min((list.current?.offsetHeight ?? 500) - 86, size)) })}
          reset={resetBots}/>}
      </div>
      <section className="projects-section">
        <div className="section-heading">
          <button className="collapse-heading" aria-expanded={projectsOpen} onClick={() => desk().toggleCollapsed("projects")}>
            项目 {!projectsOpen && <ChevronRight/>}
          </button>
          {groups.length > 0 && workspaceView.groupBy !== "none" && <IconButton className="on-hover"
            label={workspaceView.groupBy === "project" ? "折叠或展开所有项目" : "折叠或展开所有分组"} shortcut="toggleProjects" onClick={toggleProjects}>
            <ChevronsDownUp/>
          </IconButton>}
          {snap.projects.length > 0 && <WorkspaceControls projects={visibleProjects} view={workspaceView} clear={clear}/>}
          <Popup label="添加项目或工作区" trigger={<Plus/>} align="end">
            <Action icon={<FolderOpen/>} onClick={() => report(addProject())}>添加本地项目</Action>
            {snap.flowProjects && <Action icon={<Layers/>} disabled={snap.projects.length < 2}
              onClick={() => setCreating(true)}>新建联合项目</Action>}
            <Action icon={<Pencil/>} onClick={() => show({ type: "import" })}>输入文件夹路径</Action>
            {window.flowDesktop?.setupProject && <Action icon={<FolderPlus/>} onClick={() => show({ type: "projectSetup" })}>新建或克隆项目</Action>}
            {window.flowDesktop?.listOrcaProjects && <Action icon={<FolderClosed/>} onClick={() => show({ type: "orcaProjects" })}>从 Orca 添加项目</Action>}
            {snap.projects.length > 0 && <><hr/>{snap.projects.filter(p => p.isGitRepo).map(p =>
              <Action key={p.id} icon={<GitBranch/>} onClick={() => createWorktree(p)}>为 {p.name} 新建工作区</Action>)}</>}
          </Popup>
        </div>
        {creating && <ProjectEditor close={() => setCreating(false)}/>}
        {!!hiddenProjectIds.length && <HiddenProjects snapshot={snap} ids={hiddenProjectIds}/>}
        {projectsOpen && snap.projects.length > 0 && <FilterSummary projects={visibleProjects} view={workspaceView} clear={clear}
          hidden={!!wtId && !groups.some(group => group.rows.some(row => row.wt.id === wtId))}/>}
        {projectsOpen && <div className="side-scroll project-list">
          {joint.map(project => <ProjectGroups key={project.id} project={project}/>)}
          {groups.map(group => <WorkspaceSection key={group.id} group={group} sessions={sessions}/>)}
          {!!snap.projects.length && !groups.length && !joint.length && <p className="empty-note" role="status">
            {visibleProjects.length ? "没有匹配的工作区" : "项目均已隐藏，可在上方恢复"}
          </p>}
          {!snap.projects.length && <button className="import-link" onClick={() => report(addProject())}><Plus size={14}/>添加项目</button>}
        </div>}
      </section>
    </div>
  </aside>;
}

export function toggleProjects() {
  const { prefs } = desk();
  if (prefs.workspaceView.groupBy === "none") return desk().toggleCollapsed("projects");
  const ids = workspaceGroups(flow().snapshot, prefs, useActivity.getState().unread).map(g => g.id);
  for (const p of flow().snapshot.flowProjects ?? []) {
    if (p.revision && !flow().snapshot.projects.some(root => root.id === p.id)) ids.push(p.id);
  }
  const { collapsed } = prefs;
  const other = collapsed.filter(id => !ids.includes(id) && id !== "projects");
  desk().configure({ collapsed: collapsed.includes("projects") || ids.every(id => collapsed.includes(id)) ? other : [...other, ...ids] });
}
