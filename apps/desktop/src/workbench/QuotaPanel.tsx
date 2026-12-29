import { useEffect, useState } from "react";
import { ArrowLeftRight, ArrowUpRight, Check, RefreshCw, Settings, UserRoundCog } from "lucide-react";
import type { AgentProviderId, AgentQuota, AppStateSnapshot } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, openChat, persistAgentSettings, report, show } from "./actions";
import { agentPreferences, useDesk } from "./desk";
import { Action, AgentIcon, IconButton } from "./ui";
import { UsageAction } from "./LocalUsage";
import {
  countdown, displayedPercent, formatBalance, formatRelativeFetched, quotaFor, quotaLevel, supportsQuota,
  type QuotaDisplay,
} from "./accountQuota";

export { quotaLevel };

export function quotaRows(snap: AppStateSnapshot) {
  const linked = new Set(snap.terminals.filter(t => t.status === "running").map(t => t.linkedAgentSessionId));
  const running = snap.agentSessions.filter(s => s.status === "running" || linked.has(s.id));
  return snap.installedAgents.filter(a => a.installed && a.enabled !== false && a.providerId !== "mock").map(agent => ({
    agent,
    quota: quotaFor(agent, snap.agentQuotas),
    sessions: running.filter(s => s.providerId === agent.providerId),
  }));
}

function QuotaDetail({ quota, now, display }: { quota?: AgentQuota; now: number; display: QuotaDisplay }) {
  if (!quota || quota.status === "unavailable") return <p>暂无配额数据</p>;
  if (quota.status === "expired") return <p>登录已过期，请在 CLI 中重新登录后刷新配额</p>;
  if (quota.status === "unauthenticated") return <p>请登录 CLI 或检查智能体凭据</p>;
  if (quota.status === "error") return <p>读取失败，可稍后刷新</p>;
  if (quota.status === "rate_limited") return <p>请求受限{quota.retryAt && Date.parse(quota.retryAt) > now
    ? " · " + countdown(quota.retryAt, now) + "后可重试" : " · 等待重试"}</p>;
  const modeWord = display === "remaining" ? "剩余" : "已用";
  return <>
    {quota.balances?.map(balance => <div className="quota-balance" key={balance.currency}>
      可用余额 <strong>{formatBalance(balance)}</strong>
    </div>)}
    {quota.buckets.map(({ label, usedPercent, resetAt }, index) => {
      const value = displayedPercent(usedPercent, display);
      return <div key={index} className="quota-bucket" data-level={quotaLevel(usedPercent)}>
        <span className="truncate" title={label}>{label}</span>
        <div className="quota-track" role="progressbar" aria-label={label + modeWord}
          aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}>
          <div style={{ width: value + "%" }}/>
        </div>
        <strong>{value}%</strong>
        {resetAt && <time dateTime={resetAt} title={new Date(resetAt).toLocaleString()}>
          {countdown(resetAt, now)}{Date.parse(resetAt) > now && "后重置"}
        </time>}
      </div>;
    })}
  </>;
}

export function useRefreshQuotas() {
  const available = useFlowStore(s => s.connected && !!s.snapshot.agentQuotas && s.snapshot.installedAgents.some(supportsQuota));
  const [refreshing, setRefreshing] = useState(false);
  const refresh = () => {
    if (!available || refreshing) return;
    setRefreshing(true);
    report(flow().dispatchCommand({ type: "agents.refreshQuotas", manual: true }).finally(() => setRefreshing(false)));
  };
  return { available, refreshing, refresh };
}

export function RefreshQuotas({ label, keepFocus }: { label: string; keepFocus?: boolean }) {
  const { available, refreshing, refresh } = useRefreshQuotas();
  return <button type="button" className="quota-action" onClick={refresh} disabled={!available || refreshing}
    onMouseDown={keepFocus ? e => e.preventDefault() : undefined}>
    <RefreshCw size={13} className={refreshing ? "animate-spin" : ""}/>{refreshing ? "刷新中…" : label}
  </button>;
}

export function RefreshQuotaIcon() {
  const { available, refreshing, refresh } = useRefreshQuotas();
  if (!available) return null;
  return <button type="button" className="icon-btn quota-refresh-inline" onClick={refresh} disabled={refreshing}
    title="刷新账户余额和额度" aria-label="刷新账户余额和额度">
    <RefreshCw size={11} className={refreshing ? "animate-spin" : ""}/>
  </button>;
}

export function QuotaDisplayToggle({ compact }: { compact?: boolean }) {
  const display = useDesk(s => s.prefs.quotaDisplay);
  const next: QuotaDisplay = display === "used" ? "remaining" : "used";
  const label = display === "used" ? "已用" : "剩余";
  const tip = next === "remaining" ? "当前显示已用比例，点击切换为剩余比例" : "当前显示剩余比例，点击切换为已用比例";
  return <button type="button" className={compact ? "status-item quota-mode-toggle" : "quota-action quota-display-toggle"}
    data-quota-display={display} title={tip} aria-label={tip}
    onClick={() => desk().configure({ quotaDisplay: next })}>
    <span>{label}</span>
    {!compact && <ArrowLeftRight size={11} aria-hidden="true"/>}
  </button>;
}

export function QuotaPanel({ selected, rows, openUsage }: {
  selected: AgentProviderId; rows: ReturnType<typeof quotaRows>; openUsage: () => void;
}) {
  const connected = useFlowStore(s => s.connected);
  const auto = useDesk(s => s.prefs.autoRefreshQuotas);
  const display = useDesk(s => s.prefs.quotaDisplay);
  const preferred = useFlowStore(s => agentPreferences(s.snapshot).preferred);
  const [saving, setSaving] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const setDefault = (id: AgentProviderId) => {
    setSaving(true);
    report(persistAgentSettings({ kind: "defaults", patch: { preferred: id } }).finally(() => setSaving(false)));
  };
  const ordered = [...rows].sort((a, b) => Number(b.agent.providerId === selected) - Number(a.agent.providerId === selected));
  const subtitle = !auto ? "自动查询已关闭 · 上次查询结果"
    : display === "remaining" ? "底栏显示最低剩余比例" : "底栏显示最高已用比例";
  return <div className="quota-panel">
    <div className="quota-header">
      <strong>智能体调度</strong><span>{subtitle}</span>
      <div className="spacer"/>
      <QuotaDisplayToggle/>
      <RefreshQuotas label="刷新配额"/>
      <IconButton data-close label="智能体设置" onClick={() => show({ type: "settings", page: "agents" })}><Settings/></IconButton>
    </div>
    <div className="quota-list">
      {ordered.map(({ agent, quota, sessions }) => {
        const id = agent.providerId;
        const isDefault = preferred === id;
        const fetchedRel = quota?.fetchedAt ? formatRelativeFetched(quota.fetchedAt, now) : "";
        return <section key={id} aria-label={agent.displayName} data-selected={id === selected}>
          <div className="quota-agent">
            <AgentIcon id={id} size={16}/>
            <strong className="truncate">{agent.displayName}</strong>
            {quota?.planType && <span className="quota-plan truncate" title={quota.planType}>{quota.planType}</span>}
            {fetchedRel && <time className="quota-fetched" dateTime={quota!.fetchedAt}
              title={"上次查询 " + new Date(quota!.fetchedAt).toLocaleString()}>{fetchedRel}</time>}
            <div className="spacer"/>
            <span className="quota-count" data-active={sessions.length > 0}>{sessions.length} 个运行中</span>
            {isDefault
              ? <span className="quota-default"><Check size={13}/>默认</span>
              : <button className="quota-action" aria-label={"将 " + agent.displayName + " 设为默认"}
                  disabled={saving || !connected} onClick={() => setDefault(id)}>设为默认</button>}
            <IconButton data-close label={agent.displayName + " 设置"}
              onClick={() => show({ type: "settings", agent: id })}><Settings/></IconButton>
          </div>
          <QuotaDetail quota={quota} now={now} display={display}/>
          {sessions.map(session => <button key={session.id} data-close className="quota-session"
            title={session.title} onClick={() => openChat(session.worktreeId, session.id)}>
            <span className="truncate">{session.title}</span>
            <small>{session.surface === "cli" ? "CLI" : "聊天"}</small><ArrowUpRight size={14}/>
          </button>)}
        </section>;
      })}
    </div>
    <div className="quota-footer">
      <UsageAction open={openUsage}/>
      <Action icon={<UserRoundCog/>} onClick={() => show({ type: "settings", page: "providers" })}>管理 AI 提供商账户</Action>
    </div>
  </div>;
}
