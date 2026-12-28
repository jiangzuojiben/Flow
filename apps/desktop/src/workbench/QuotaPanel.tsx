import { useEffect, useState } from "react";
import { ArrowUpRight, Check, RefreshCw, Settings } from "lucide-react";
import type { AgentProviderId, AgentQuota, AppStateSnapshot } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { flow, openChat, persistAgentSettings, report, show } from "./actions";
import { agentPreferences } from "./desk";
import { AgentIcon, IconButton } from "./ui";

export function quotaRows(snap: AppStateSnapshot) {
  const linked = new Set(snap.terminals.filter(t => t.status === "running").map(t => t.linkedAgentSessionId));
  const running = snap.agentSessions.filter(s => s.status === "running" || linked.has(s.id));
  return snap.installedAgents.filter(a => a.installed && a.providerId !== "mock").map(agent => ({
    agent,
    quota: snap.agentQuotas?.find(q => q.providerId === agent.providerId),
    sessions: running.filter(s => s.providerId === agent.providerId),
  }));
}

export function quotaLevel(percent?: number | null) {
  if (percent == null) return;
  return percent >= 95 ? "critical" : percent >= 80 ? "warning" : "normal";
}

function countdown(at: string, now: number) {
  const seconds = Math.ceil((Date.parse(at) - now) / 1000);
  if (!(seconds > 0)) return "等待更新";
  if (seconds < 60) return seconds + " 秒";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + " 分";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + " 小时 " + minutes % 60 + " 分";
  return Math.floor(hours / 24) + " 天 " + hours % 24 + " 小时";
}

function QuotaDetail({ quota, now }: { quota?: AgentQuota; now: number }) {
  if (!quota || quota.status === "unavailable") return <p>暂无配额数据</p>;
  if (quota.status === "expired") return <p>登录已过期，请在 CLI 中重新登录后刷新配额</p>;
  if (quota.status === "unauthenticated") return <p>请登录 CLI 或检查智能体凭据</p>;
  if (quota.status === "error") return <p>读取失败，可稍后刷新</p>;
  if (quota.status === "rate_limited") return <p>请求受限{quota.retryAt && Date.parse(quota.retryAt) > now
    ? " · " + countdown(quota.retryAt, now) + "后可重试" : " · 等待重试"}</p>;
  return <>
    {quota.balances?.map(({ currency, amount }) => <div className="quota-balance" key={currency}>
      可用余额 <strong>{currency} {amount.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 6 })}</strong>
    </div>)}
    {quota.buckets.map(({ label, usedPercent, resetAt }, index) =>
      <div key={index} className="quota-bucket" data-level={quotaLevel(usedPercent)}>
        <span className="truncate" title={label}>{label}</span>
        <div className="quota-track" role="progressbar" aria-label={label + "已用"}
          aria-valuenow={usedPercent} aria-valuemin={0} aria-valuemax={100}>
          <div style={{ width: usedPercent + "%" }}/>
        </div>
        <strong>{usedPercent}%</strong>
        {resetAt && <time dateTime={resetAt} title={new Date(resetAt).toLocaleString()}>
          {countdown(resetAt, now)}{Date.parse(resetAt) > now && "后重置"}
        </time>}
      </div>)}
  </>;
}

export function QuotaPanel({ selected, rows }: { selected: AgentProviderId; rows: ReturnType<typeof quotaRows> }) {
  const connected = useFlowStore(s => s.connected);
  const preferred = useFlowStore(s => agentPreferences(s.snapshot).preferred);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const refresh = () => {
    setRefreshing(true);
    report(flow().dispatchCommand({ type: "agents.refreshQuotas", manual: true }).finally(() => setRefreshing(false)));
  };
  const setDefault = (id: AgentProviderId) => {
    setSaving(true);
    report(persistAgentSettings({ kind: "defaults", patch: { preferred: id } }).finally(() => setSaving(false)));
  };
  const ordered = [...rows].sort((a, b) => Number(b.agent.providerId === selected) - Number(a.agent.providerId === selected));
  return <div className="quota-panel">
    <div className="quota-header">
      <strong>智能体调度</strong><span>状态栏显示最高已用比例</span>
      <div className="spacer"/>
      <button className="quota-action" onClick={refresh} disabled={!connected || refreshing}>
        <RefreshCw size={13} className={refreshing ? "animate-spin" : ""}/>{refreshing ? "刷新中…" : "刷新配额"}
      </button>
      <IconButton data-close label="智能体设置" onClick={() => show({ type: "settings", page: "agents" })}><Settings/></IconButton>
    </div>
    <div className="quota-list">
      {ordered.map(({ agent, quota, sessions }) => {
        const id = agent.providerId;
        const isDefault = preferred === id;
        return <section key={id} aria-label={agent.displayName} data-selected={id === selected}>
          <div className="quota-agent">
            <AgentIcon id={id} size={16}/>
            <strong className="truncate">{agent.displayName}</strong>
            {quota?.planType && <span className="quota-plan truncate" title={quota.planType}>{quota.planType}</span>}
            <div className="spacer"/>
            <span className="quota-count" data-active={sessions.length > 0}>{sessions.length} 个运行中</span>
            {agent.enabled === false ? <span>已停用</span> : isDefault
              ? <span className="quota-default"><Check size={13}/>默认</span>
              : <button className="quota-action" aria-label={"将 " + agent.displayName + " 设为默认"}
                  disabled={saving || !connected} onClick={() => setDefault(id)}>设为默认</button>}
            <IconButton data-close label={agent.displayName + " 设置"}
              onClick={() => show({ type: "settings", agent: id })}><Settings/></IconButton>
          </div>
          {agent.enabled !== false && <QuotaDetail quota={quota} now={now}/>}
          {sessions.map(session => <button key={session.id} data-close className="quota-session"
            title={session.title} onClick={() => openChat(session.worktreeId, session.id)}>
            <span className="truncate">{session.title}</span>
            <small>{session.surface === "cli" ? "CLI" : "聊天"}</small><ArrowUpRight size={14}/>
          </button>)}
        </section>;
      })}
    </div>
  </div>;
}
