import { lazy, Suspense, useLayoutEffect, useRef } from "react";
import {
  ArrowRightLeft, Columns2, Ellipsis, FileDiff, FileText, Globe, Hand, History, LoaderCircle, Maximize2, Minimize2, MessageSquare,
  MessageSquarePlus, PanelLeftOpen, Settings, Pencil, Pin, Plus, Rows2, SquareTerminal, Trash2, Users, X,
} from "lucide-react";
import { agentSurface, canLaunch, chooseAgent, type WorktreeRecord } from "@flow/shared";
import { SidebarToggleIcon } from "../assets/SidebarToggleIcon";
import { useFlowStore } from "../store/useFlowStore";
import { agentPreferences, useBuffers, useDesk } from "./desk";
import { useDraftStatus } from "./promptDrafts";
import { useActivity } from "./activity";
import {
  closeTab, deleteChat, desk, flow, merge, newAgent, newBrowser, newChat, newFile, newTerminal, reopen, report, show, split, switchSurface, toggleExpanded,
} from "./actions";
import { activeTab, getChat, moveTab, providerNames, surfaceAction, tabName, type Group, type Tab } from "./tabs";
import { AppMenu } from "./Sidebar";
import { Action, AgentIcon, Avatar, IconButton, Popup, ResizeHandle } from "./ui";
import { Chat } from "./Chat";
import { Composer } from "./Composer";
import { BrowserTab, usePreviews } from "./BrowserTab";
import { Room } from "./Room";
import { TerminalShellMenu } from "./TerminalShells";
import { tabColor } from "./tabAppearance";
import { TabOptions } from "./TabOptions";
import "./tabNavigation.css";

const TerminalView = lazy(() => import("./TerminalView").then(m => ({ default: m.TerminalView })));
const Editor = lazy(() => import("./Editor").then(m => ({ default: m.Editor })));
const DiffReview = lazy(() => import("./DiffReview"));

function NewTab({ index }: { index: number }) {
  const snap = useFlowStore(s => s.snapshot);
  const settings = agentPreferences(snap);
  const agents = snap.installedAgents.filter(a => canLaunch(a));
  const preferred = settings.preferred === "blank" ? undefined : chooseAgent(agents, settings.preferred);
  return <Popup label="新标签页" className="icon-btn add-tab" trigger={<Plus/>} width={262}>
    <Action icon={preferred ? <AgentIcon id={preferred.providerId}/> : <SquareTerminal/>}
      shortcut="newAgent" onClick={() => newAgent(undefined, index)}>新建智能体</Action>
    <Action icon={<MessageSquarePlus/>} onClick={() => newChat(undefined, undefined, index)}>新建聊天</Action>
    <Action icon={<SquareTerminal/>} shortcut="newTerminal" onClick={() => report(newTerminal(undefined, index))}>新建终端</Action>
    <Action icon={<Globe/>} shortcut="newBrowser" onClick={() => newBrowser(index)}>新建浏览器标签</Action>
    <Action icon={<FileText/>} shortcut="openFile" onClick={() => show({ type: "search", scope: "files" })}>打开文件</Action>
    <Action icon={<FileText/>} shortcut="newMarkdown" onClick={() => newFile(true)}>新建 Markdown</Action>
    <TerminalShellMenu index={index}/>
    <hr/><div className="menu-title">智能体</div>
    {agents.map(a => {
      const cli = agentSurface(settings, a) === "cli";
      const name = providerNames[a.providerId];
      return <div key={a.providerId} className="launcher-agent">
        <Action icon={<AgentIcon id={a.providerId}/>} hint={cli ? "CLI" : "聊天"} onClick={() => newAgent(a.providerId, index)}>
          {name}
        </Action>
        {a.supportsInteractiveCli && a.supportsStructuredChat &&
          <IconButton label={name + (cli ? " Chat" : " CLI")} data-close
            onClick={() => cli ? newChat(a.providerId, undefined, index) : report(newTerminal(a.providerId, index))}>
            {cli ? <MessageSquare/> : <SquareTerminal/>}
          </IconButton>}
      </div>;
    })}
    <Action icon={<Settings/>} onClick={() => show({ type: "settings" })}>管理智能体</Action>
    <hr/>
    <Action icon={<History/>} onClick={() => show({ type: "search", scope: "chats" })}>会话历史</Action>
  </Popup>;
}

function TabStrip({ wt, group, index, last, splitView, down }: {
  wt: WorktreeRecord; group: Group; index: number; last: boolean; splitView: boolean; down: boolean;
}) {
  const snap = useFlowStore(s => s.snapshot);
  const switching = useFlowStore(s => s.switchingSurface);
  const prefs = useDesk(s => s.prefs);
  const closed = useDesk(s => s.layouts[wt.id]?.closed.length);
  const expanded = useDesk(s => s.layouts[wt.id]?.expanded);
  const dirty = useBuffers(s => s.files);
  const unread = useActivity(s => s.unread);
  const previews = usePreviews();
  const strip = useRef<HTMLDivElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const tab = activeTab(group);
  const chat = getChat(tab, snap);
  const cli = chat && "surface" in chat && chat.surface === "cli";
  const agent = chat && snap.installedAgents.find(a => a.providerId === chat.providerId);
  const top = expanded || !down || index === 0;
  useLayoutEffect(() => {
    strip.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [group.active, tab.pinned, expanded]);
  const drop = (e: React.DragEvent, before?: string) => {
    const id = e.dataTransfer.getData("application/x-flow-tab");
    if (!id) return;
    e.preventDefault();
    e.stopPropagation();
    desk().update(wt.id, l => moveTab(l, id, index, before));
  };
  return <div className={"tab-bar title-drag" + (top && (last || down) ? " native-inset" : "")}>
    {(index === 0 || expanded) && !prefs.leftOpen && <>
      <AppMenu/>
      <IconButton label="显示侧边栏" shortcut="toggleLeft" onClick={() => desk().configure({ leftOpen: true })}><PanelLeftOpen/></IconButton>
    </>}
    <div ref={strip} role="tablist" aria-label="工作区标签页" className="tab-scroll"
      onWheel={e => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY; }}
      onDragOver={e => { if (e.dataTransfer.types.includes("application/x-flow-tab")) e.preventDefault(); }}
      onDrop={e => drop(e)}>
      {group.tabs.map(t => {
        const active = t.id === tab.id;
        const agent = getChat(t, snap);
        const bot = agent && snap.roleBots.find(b => b.id === agent.botId);
        const title = previews[t.id]?.title || tabName(t, snap);
        const color = tabColor(t);
        const isCli = agent && "surface" in agent && agent.surface === "cli";
        const running = agent && "status" in agent && agent.status === "running";
        const pending = running && snap.agentApprovals?.some(a => a.sessionId === t.id);
        const activate = () => desk().open(wt.id, t, index);
        return <div role="tab" aria-selected={active} aria-label={title} tabIndex={active ? 0 : -1}
          aria-description={[t.pinned && "已置顶", color?.name].filter(Boolean).join("，") || undefined}
          data-pinned={t.pinned || undefined} data-color={color?.id}
          style={color && { boxShadow: "inset 0 -2px " + color.value }}
          key={t.id} className="tab" draggable title={t.kind === "file" || t.kind === "diff" ? t.path : title}
          onDragStart={e => { e.dataTransfer.setData("application/x-flow-tab", t.id); e.dataTransfer.effectAllowed = "move"; }}
          onDrop={e => drop(e, t.id)}
          onClick={activate}
          onKeyDown={e => {
            if (e.target !== e.currentTarget) return;
            if (e.key === "Enter" || e.key === " ") activate();
            if (e.key === "Delete") closeTab(wt.id, t);
            if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
              const tabs = group.tabs;
              const next = (tabs.indexOf(t) + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
              desk().open(wt.id, tabs[next], index);
              (strip.current?.children[next] as HTMLElement)?.focus();
            }
          }}
          onAuxClick={e => { if (e.button === 1) closeTab(wt.id, t); }}
          onDoubleClick={() => { if (agent || t.kind === "terminal") show({ type: "rename", wtId: wt.id, tab: t }); }}
          onContextMenu={e => {
            e.preventDefault();
            activate();
            popup.current?.querySelector("button")?.click();
          }}>
          {t.pinned && <Pin size={12} aria-label="已置顶"/>}
          {pending ? <Hand size={13} color="var(--warning)" aria-label="等待审批"/> :
            running ? <LoaderCircle size={13} className="animate-spin"/> :
            t.kind === "file" ? <FileText size={13}/> :
            t.kind === "diff" ? <FileDiff size={13}/> :
            t.kind === "browser" ? <Globe size={13}/> :
            t.kind === "room" ? <Users size={13}/> :
            isCli || t.kind === "terminal" ? <SquareTerminal size={13}/> :
            bot ? <Avatar bot={bot} size={14}/> : agent ? <AgentIcon id={agent.providerId} size={12}/> : <MessageSquare size={13}/>}
          <span className="truncate">{title}</span>
          {unread.includes(t.id) && <span className="message-dot" title="有未读消息"/>}
          {dirty[wt.id + ":" + t.id] && <span className="modified" title="未保存"/>}
          <IconButton label={"关闭选项卡 " + title} className="tab-close"
            onClick={e => { e.stopPropagation(); closeTab(wt.id, t); }}><X/></IconButton>
        </div>;
      })}
    </div>
    <NewTab index={index}/>
    <div className="spacer" onDragOver={e => { if (e.dataTransfer.types.includes("application/x-flow-tab")) e.preventDefault(); }} onDrop={e => drop(e)}/>
    {expanded && <IconButton label="还原窗格" shortcut="expandPane" onClick={toggleExpanded}><Minimize2/></IconButton>}
    <div className="tab-tools" ref={popup}>
      <Popup label="窗格操作" trigger={<Ellipsis/>} align="end" width={244}>
        {chat && agent?.supportsStructuredChat && agent.supportsInteractiveCli && <Action icon={cli ? <MessageSquare/> : <SquareTerminal/>} shortcut="switchSurface"
          disabled={switching || "status" in chat && chat.status === "running"} onClick={() => report(switchSurface(wt.id, tab))}>
          {surfaceAction(chat, agent).label}
        </Action>}
        {(chat || tab.kind === "terminal") && <Action icon={<Pencil/>} onClick={() => show({ type: "rename", wtId: wt.id, tab })}>重命名标签页</Action>}
        <TabOptions wtId={wt.id} tab={tab}/>
        <hr/>
        <Action icon={<Columns2/>} shortcut="splitRight" onClick={() => split("right")}>向右拆分</Action>
        <Action icon={<Rows2/>} shortcut="splitDown" onClick={() => split("down")}>向下拆分</Action>
        {splitView && <>
          <Action icon={expanded ? <Minimize2/> : <Maximize2/>} shortcut="expandPane" onClick={toggleExpanded}>
            {expanded ? "还原窗格" : "展开窗格"}
          </Action>
          <Action icon={<ArrowRightLeft/>} onClick={() => desk().update(wt.id, l => moveTab(l, tab.id, 1 - index))}>移至另一个窗格</Action>
          <Action onClick={merge}>合并窗格</Action>
        </>}
        <hr/>
        <Action icon={<History/>} shortcut="reopen" disabled={!closed} onClick={reopen}>重新打开已关闭标签页</Action>
        <Action icon={<X/>} shortcut="closeTab" onClick={() => closeTab(wt.id, tab)}>关闭标签页</Action>
        {tab.kind === "session" && <Action icon={<Trash2/>} danger disabled={chat && "status" in chat && chat.status === "running"}
          onClick={() => deleteChat(tab)}>删除会话</Action>}
      </Popup>
      {top && (last || down) && <RightToggle/>}
    </div>
  </div>;
}

export function RightToggle() {
  const open = useDesk(s => s.prefs.rightOpen);
  return <IconButton label="切换右侧边栏" shortcut="toggleRight" aria-pressed={open} onClick={() => {
    flow().setActiveNav("workspace"); desk().showPanel();
  }}><SidebarToggleIcon side="right"/></IconButton>;
}

function Surface({ wt, tab, focused }: { wt: WorktreeRecord; tab: Tab; focused: boolean }) {
  const session = useFlowStore(s => s.snapshot.agentSessions.find(chat => chat.id === tab.id));
  const isolated = useDraftStatus(s => s.isolated.has(tab.id));
  if (isolated) return <div role="alert" className="composer-alert">此聊天的草稿归属待核对，暂时无法发送。</div>;
  if (tab.kind === "terminal") return <TerminalView id={tab.id} focused={focused}/>;
  if (tab.kind === "file") return <Editor wt={wt} tab={tab} focused={focused}/>;
  if (tab.kind === "diff") return <DiffReview wt={wt} path={tab.path} focused={focused}/>;
  if (tab.kind === "draft" && tab.recoveryOnly) return <div className="chat">
    <div className="chat-empty"><h2>恢复期间的输入</h2>
      <p>聊天归属与原稿不一致，输入已单独保留。请核对工作区，复制到正确的聊天后再发送。</p>
    </div>
    <Composer wt={wt} chat={tab} focused={focused}/>
  </div>;
  if (tab.kind === "draft") return <Chat wt={wt} chat={tab} focused={focused}/>;
  if (tab.kind === "room") return <Room id={tab.id} wt={wt} focused={focused}/>;
  if (!session) return null;
  if (session.surface === "cli") return <TerminalView id={session.activeTerminalId} sessionId={session.id} focused={focused}/>;
  return <Chat wt={wt} chat={session} focused={focused}/>;
}

export function Panes({ wt }: { wt: WorktreeRecord }) {
  const layout = useDesk(s => s.layouts[wt.id]);
  const frame = useRef<HTMLDivElement>(null);
  if (!layout) return null;
  const splitView = layout.groups.length > 1;
  const expanded = splitView && layout.expanded;
  const down = splitView && !expanded && layout.direction === "down";
  const length = () => (down ? frame.current?.clientHeight : frame.current?.clientWidth) || 1;
  const setRatio = (ratio: number) => desk().update(wt.id, l => ({ ...l, ratio: Math.max(0.24, Math.min(0.76, ratio)) }));
  return <div ref={frame} className={"panes" + (down ? " vertical" : "")}>
    {layout.groups.map((g, index) => {
      const tab = activeTab(g);
      const focused = layout.focused === index;
      return <section className={`pane${focused ? " focused" : ""}`} key={index} aria-label={`窗格 ${index + 1}`}
        style={expanded ? { display: focused ? undefined : "none", border: "none" } :
          splitView && !index ? { flex: "0 0 " + layout.ratio * 100 + "%" } : undefined}
        onFocusCapture={() => { if (!focused) desk().update(wt.id, l => ({ ...l, focused: index })); }}
        onPointerDownCapture={() => { if (!focused) desk().update(wt.id, l => ({ ...l, focused: index })); }}>
        <TabStrip wt={wt} group={g} index={index} last={expanded || index === layout.groups.length - 1} splitView={splitView} down={down}/>
        <div className="surface" role="tabpanel">
          {g.tabs.filter(t => t.kind === "browser").map(t =>
            <BrowserTab key={t.id} wtId={wt.id} id={t.id} active={tab.id === t.id} focused={focused}/>)}
          <Suspense fallback={<div className="chat-empty"><LoaderCircle size={18} className="animate-spin"/></div>}>
            {tab.kind !== "browser" && <Surface wt={wt} key={tab.id} tab={tab} focused={focused}/>}
          </Suspense>
        </div>
        {splitView && !expanded && index === 0 && <ResizeHandle axis={down ? "y" : "x"} label="调整窗格大小"
          size={() => layout.ratio * length()} onSize={size => setRatio(size / length())} reset={() => setRatio(0.5)}/>}
      </section>;
    })}
  </div>;
}
