import { useEffect, useState } from "react";
import { Activity, Coffee, GitBranch, Hand, MessagesSquare, Plug, RefreshCw, Settings, SquareTerminal, WifiOff } from "lucide-react";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, report, show, showChange, toggleFloating } from "./actions";
import { useDesk } from "./desk";
import { Action, AgentIcon, IconButton, Popup } from "./ui";
import { providerNames } from "./tabs";

export function StatusBar() {
  const snap = useFlowStore(s => s.snapshot);
  const diff = useFlowStore(s => s.activeDiff);
  const connected = useFlowStore(s => s.connected);
  const current = useFlowStore(s => s.selectedWorktreeId);
  const floating = useDesk(s => current ? s.layouts[current]?.floating : undefined);
  const [awake, setAwake] = useState(false);
  const preventAgentSleep = useDesk(s => s.prefs.preventAgentSleep);
  const display = useDesk(s => s.prefs.keepScreenOn);
  const autoAwake = preventAgentSleep && connected && snap.agentSessions.some(a => a.status === "running");
  useEffect(() => {
    if (window.flowDesktop?.keepAwake) report(window.flowDesktop.keepAwake(awake || autoAwake, display));
  }, [autoAwake, awake, display]);
  const showPanel = (panel: "events" | "diff") => {
    flow().setActiveNav("workspace");
    desk().showPanel(panel, false);
  };
  const terminals = snap.terminals.filter(t => t.status === "running");
  return <footer className="status-bar" data-connected={connected}>
    <IconButton label="会话中心" shortcut="sessionCenter" className="session-center-trigger"
      onClick={() => show({ type: "sessionCenter" })}><MessagesSquare/><span>会话中心</span></IconButton>
    <Popup label="本机智能体" className="status-item" above trigger={<span>本机</span>} width={265}>
      <div className="menu-title">本机智能体</div>
      {snap.installedAgents.filter(a => a.installed).map(agent =>
        <Action key={agent.providerId} icon={<AgentIcon id={agent.providerId}/>}
          hint={agent.enabled === false ? "已停用" : "已安装"} onClick={() => show({ type: "settings", agent: agent.providerId })}>{agent.displayName}</Action>)}
      <hr/><Action icon={<Settings/>} shortcut="settings" onClick={() => show({ type: "settings" })}>设置</Action>
    </Popup>
    {snap.installedAgents.filter(a => a.installed && a.enabled !== false && a.providerId !== "mock").map(a => {
      const count = snap.agentSessions.filter(s => s.providerId === a.providerId && s.surface === "chat" &&
        s.status === "running" && !snap.agentApprovals?.some(p => p.sessionId === s.id)).length;
      return <button className="status-item agent-status" key={a.providerId} onClick={() => show({ type: "sessionCenter", provider: a.providerId })}
        title={`${providerNames[a.providerId]} · ${count} 个聊天回合运行中`}>
        <AgentIcon id={a.providerId} size={12}/>{count}
      </button>;
    })}
    <IconButton label="刷新工作区变更" onClick={() => void flow().refreshDiff()}><RefreshCw/></IconButton>
    <div className="spacer"/>
    {!!snap.agentApprovals?.length && <button className="status-item" title="查看智能体提问和工具审批"
      onClick={() => flow().setActiveNav("inbox")}><Hand/>{snap.agentApprovals.length} 项{snap.agentApprovals.some(a => a.questions) ? "待处理" : "待审批"}</button>}
    {current && <IconButton label="浮动终端" shortcut="floating" className="icon-btn floating-toggle"
      aria-pressed={!!floating?.visible} onClick={() => report(toggleFloating())}><SquareTerminal/></IconButton>}
    {diff && diff.changedFiles.length > 0 && <button className="status-item" onClick={() => showChange(diff.worktreeId, "")} title="查看更改">
      <GitBranch/>{diff.changedFiles.length}
    </button>}
    {window.flowDesktop?.keepAwake && <IconButton label={autoAwake ? "智能体运行时防止休眠" : awake ? "允许电脑休眠" : "防止电脑休眠"}
      aria-pressed={awake || autoAwake} disabled={autoAwake} onClick={() => setAwake(!awake)}><Coffee/></IconButton>}
    <IconButton label="运行时事件" onClick={() => showPanel("events")}><Activity/></IconButton>
    <Popup label="本地运行时与终端" className="status-item" above align="end" width={245}
      trigger={connected ? <><Plug/>{terminals.length}</> : <><WifiOff/>正在重连…</>}>
      <div className="menu-title">{connected ? "已连接本地运行时" : "运行时已断开"}</div>
      {terminals.length ? terminals.map(t =>
        <Action key={t.id} icon={<SquareTerminal/>} onClick={() => {
          flow().selectWorktree(t.worktreeId);
          desk().open(t.worktreeId, t.linkedAgentSessionId ? { kind: "session", id: t.linkedAgentSessionId } : { kind: "terminal", id: t.id });
        }}>{t.title}</Action>) : <p className="menu-note">没有正在运行的终端</p>}
      <hr/><Action icon={<Activity/>} onClick={() => showPanel("events")}>查看事件</Action>
    </Popup>
  </footer>;
}
