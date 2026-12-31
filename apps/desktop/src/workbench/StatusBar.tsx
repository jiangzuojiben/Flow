import { useEffect, useState } from "react";
import { Activity, Coffee, GitBranch, GitFork, GitMerge, Hand, MessagesSquare, Plug, RefreshCw, Settings, SquareTerminal, TestTubeDiagonal, UserRoundCog, WifiOff } from "lucide-react";
import { useTestActivity } from "./delivery/testFeed";
import { dispatchActive, dispatchCounts, dispatchLabels, operationNames, type AgentCliHealth, type AgentQuota } from "@flow/shared";
import { openDispatch } from "./notifications";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, report, show, showChange, toggleFloating } from "./actions";
import { openActivitySidebar } from "./activity";
import { useDesk } from "./desk";
import { Action, AgentIcon, IconButton, Popup } from "./ui";
import { QuotaDisplayToggle, QuotaPanel, quotaLevel, quotaRows, RefreshQuotaIcon, RefreshQuotas } from "./QuotaPanel";
import { accountSummary, countdown, displayedPercent, formatRelativeFetched, quotaFor, supportsQuota } from "./accountQuota";
import { UpdateBadge } from "./AppUpdates";
import { TerminalResources } from "./TerminalResources";
import { LocalUsage, UsageAction } from "./LocalUsage";

const quotaStatus = {
  unauthenticated: "未登录", expired: "登录已过期", rate_limited: "请求受限", error: "查询失败", unavailable: "暂无数据",
};

function AccountRow({ agent, quota, auto, now }: { agent: AgentCliHealth; quota?: AgentQuota; auto: boolean; now: number }) {
  const summary = quota && accountSummary(quota);
  const hint = agent.providerId === "mock" ? "已安装"
    : !supportsQuota(agent) ? "不支持查询"
    : quota && quota.status !== "ok" ? quotaStatus[quota.status] : auto ? "暂无数据" : "未查询";
  const text = summary ? [summary.bucket?.label, summary.value].filter(Boolean).join(" · ") : hint;
  const resetHint = summary?.bucket?.resetAt && Date.parse(summary.bucket.resetAt) > now
    ? countdown(summary.bucket.resetAt, now) + "后重置" : "";
  const fetchedRel = quota?.fetchedAt ? formatRelativeFetched(quota.fetchedAt, now) : "";
  const level = auto && summary?.warning ? (summary.exhausted ? "critical" : "warning") : undefined;
  return <button type="button" role="menuitem" data-close className="menu-row account-row"
    title={[
      agent.displayName,
      quota?.planType,
      text,
      resetHint,
      quota && `上次查询 ${fetchedRel || new Date(quota.fetchedAt).toLocaleString()}`,
    ].filter(Boolean).join(" · ")}
    onClick={() => show({ type: "settings", agent: agent.providerId })}>
    <AgentIcon id={agent.providerId}/>
    <span className="truncate">{agent.displayName}</span>
    <small data-level={level}>
      {auto && summary?.remaining != null && (
        <span className="quota-mini-bar" data-level={summary.level} aria-hidden="true">
          <span style={{ width: summary.remaining + "%" }}/>
        </span>
      )}
      {!auto && summary && "上次 "}
      {summary?.bucket && <><span className="truncate">{summary.bucket.label}</span> · </>}
      <span className="truncate">{summary?.value ?? hint}</span>
    </small>
  </button>;
}

export function StatusBar() {
  const snap = useFlowStore(s => s.snapshot);
  const diff = useFlowStore(s => s.activeDiff);
  const connected = useFlowStore(s => s.connected);
  const activeTests = useTestActivity(connected);
  const current = useFlowStore(s => s.selectedWorktreeId);
  const activeDispatches = snap.dispatches?.filter(r => dispatchActive(r.state)) ?? [];
  const progress = dispatchCounts({ tasks: activeDispatches.flatMap(r => r.tasks) });
  const pending = new Set(snap.agentApprovals?.map(a => a.sessionId));
  const requestLabel = snap.agentApprovals?.every(a => a.questions) ? "待回答"
    : snap.agentApprovals?.some(a => a.questions) ? "待回应" : "待审批";
  const needsInput = activeDispatches.some(r => r.tasks.some(t => t.state === "running" && t.sessionId && pending.has(t.sessionId)));
  const recentDispatches = snap.dispatches?.filter(r => !dispatchActive(r.state)).slice(0, 3) ?? [];
  const floating = useDesk(s => current ? s.layouts[current]?.floating : undefined);
  const [awake, setAwake] = useState(false);
  const [usage, setUsage] = useState(false);
  const preventAgentSleep = useDesk(s => s.prefs.preventAgentSleep);
  const display = useDesk(s => s.prefs.keepScreenOn);
  const autoAwake = preventAgentSleep && connected && snap.agentSessions.some(a => a.status === "running");
  const rows = quotaRows(snap);
  const auto = useDesk(s => s.prefs.autoRefreshQuotas);
  const quotaDisplay = useDesk(s => s.prefs.quotaDisplay);
  const hasAnyPercent = auto && connected && rows.some(r => r.quota?.status === "ok" && r.quota.usedPercent != null);
  const now = Date.now();
  const inventory = snap.installedAgents.filter(supportsQuota).map(a => a.providerId).join(",");
  const canRefresh = auto && connected && !!inventory && snap.agentQuotas !== undefined;
  useEffect(() => {
    if (!canRefresh) return;
    // The runtime deduplicates requests from multiple windows and enforces the per-account TTL.
    const refresh = () => report(flow().dispatchCommand({ type: "agents.refreshQuotas" }));
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => window.clearInterval(timer);
  }, [canRefresh, inventory, snap.agentSettings?.revision]);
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
    {current && <Popup label="任务分派" className="status-item dispatch-trigger" above width={320}
      trigger={<>{needsInput ? <Hand className="dispatch-pending"/> : <GitFork/>}<span>分派</span>
        {!!progress.total && <b title={activeDispatches.length + " 批分派 · 已完成 " + progress.succeeded + " 项，共 " + progress.total + " 项"}>
          {progress.succeeded}/{progress.total}</b>}</>}>
      <Action icon={<GitFork/>} onClick={() => openDispatch()}>当前项目的任务分派</Action>
      {[...activeDispatches, ...recentDispatches].map(r => {
        const counts = dispatchCounts(r);
        const needs = r.tasks.some(t => t.state === "running" && t.sessionId && pending.has(t.sessionId));
        return <Action key={r.id} icon={needs ? <Hand/> : <GitBranch/>}
          hint={(needs ? "待处理" : dispatchLabels[r.state]) + " · " + counts.succeeded + "/" + counts.total}
          title={snap.projects.find(p => p.id === r.projectId)?.name + " · " + r.title}
          onClick={() => openDispatch(r)}>{r.title}</Action>;
      })}
    </Popup>}
    <Popup label="本机智能体" className="status-item" above trigger={<span>本机</span>} width={352}>
      <div className="quota-header">
        <strong>本机智能体</strong>
        {!auto && <span>自动查询已关闭</span>}
        <div className="spacer"/>
        <RefreshQuotas label="刷新余额"/>
      </div>
      <div className="quota-list">
        {snap.installedAgents.filter(a => a.installed && a.enabled !== false).map(agent =>
          <AccountRow key={agent.providerId} agent={agent} auto={auto && connected} now={now}
            quota={quotaFor(agent, snap.agentQuotas)}/>)}
      </div>
      <hr/>
      <UsageAction open={() => setUsage(true)}/>
      <Action icon={<UserRoundCog/>} onClick={() => show({ type: "settings", page: "providers" })}>AI 提供商账户</Action>
      <Action icon={<Settings/>} shortcut="settings" onClick={() => show({ type: "settings" })}>设置</Action>
    </Popup>
    {!!rows.length && <div className="quota-strip">
      {hasAnyPercent && <QuotaDisplayToggle compact/>}
      {rows.map(({ agent, quota, sessions }) => {
        const used = auto && connected && quota?.status === "ok" ? quota.usedPercent : null;
        const shown = used == null ? null : displayedPercent(used, quotaDisplay);
        const level = quotaLevel(used);
        const acct = auto && connected && quota ? accountSummary(quota) : undefined;
        const summary = shown != null ? (quotaDisplay === "remaining" ? "最低剩余 " : "最高已用 ") + shown + "%"
          : acct?.value ? "余额 " + acct.value : "暂无已用比例";
        return <Popup key={agent.providerId} className="status-item quota-pill" above width={452}
          label={`${agent.displayName} · ${summary} · ${sessions.length} 个运行中 · 智能体调度`}
          trigger={<>
            <AgentIcon id={agent.providerId} size={12}/>
            {shown != null && <span className="quota-mini-bar" data-level={level} aria-hidden="true">
              <span style={{ width: shown + "%" }}/>
            </span>}
            <span data-level={level}>{shown == null ? "—" : shown + "%"}</span>
            {!!sessions.length && <sup>{sessions.length}</sup>}
          </>}>
          <QuotaPanel selected={agent.providerId} rows={rows} openUsage={() => setUsage(true)}/>
        </Popup>;
      })}
      <RefreshQuotaIcon/>
    </div>}
    {usage && <LocalUsage close={() => setUsage(false)}/>}
    <IconButton label="刷新工作区变更" onClick={() => void flow().refreshDiff()}><RefreshCw/></IconButton>
    <div className="spacer"/>
    <UpdateBadge/>
    {activeTests.length > 0 && <button className="status-item" title={activeTests.map(t => t.branch + " · " + t.passed + "/" + t.total).join("\n")}
      onClick={() => show({ type: "delivery", worktreeId: activeTests.find(t => t.worktreeId === current)?.worktreeId ?? activeTests[0].worktreeId })}>
      <TestTubeDiagonal/>测试中 {activeTests.length}
    </button>}
    {!!snap.agentApprovals?.length && <button className="status-item" title="查看智能体提问和工具审批"
      onClick={() => openActivitySidebar()}><Hand/>{snap.agentApprovals.length} 项{requestLabel}</button>}
    {current && <IconButton label="浮动终端" shortcut="floating" className="icon-btn floating-toggle"
      aria-pressed={!!floating?.visible} onClick={() => report(toggleFloating())}><SquareTerminal/></IconButton>}
    {diff?.gitOperation && diff.worktreeId === current ? <button className="status-item status-operation"
      onClick={() => show({ type: "integration", worktreeId: diff.worktreeId })}
      title={diff.branch + " · 查看进行中的 Git 操作"}>
      <GitMerge/>{operationNames[diff.gitOperation]}待处理
    </button> : diff && diff.changedFiles.length > 0 && <button className="status-item" onClick={() => showChange(diff.worktreeId, "")} title="查看更改">
      <GitBranch/>{diff.changedFiles.length}
    </button>}
    {window.flowDesktop?.keepAwake && <IconButton label={autoAwake ? "智能体运行时防止休眠" : awake ? "允许电脑休眠" : "防止电脑休眠"}
      aria-pressed={awake || autoAwake} disabled={autoAwake} onClick={() => setAwake(!awake)}><Coffee/></IconButton>}
    <IconButton label="运行时事件" onClick={() => showPanel("events")}><Activity/></IconButton>
    <Popup label="本地运行时与终端" className="status-item" above align="end" width={366}
      trigger={connected ? <><Plug/>{terminals.length}</> : <><WifiOff/>正在重连…</>}>
      <div className="menu-title">{connected ? "已连接本地运行时" : "运行时已断开"}</div>
      <TerminalResources/>
      <hr/><Action icon={<Activity/>} onClick={() => showPanel("events")}>查看事件</Action>
    </Popup>
  </footer>;
}
