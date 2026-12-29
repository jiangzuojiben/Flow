import { useEffect, useId, useState } from "react";
import { Settings, Wallet } from "lucide-react";
import { agentNames, contextUsage, type AgentQuota, type AgentSessionRecord } from "@flow/shared";
import { accountSummary, countdown, formatRelativeFetched } from "./accountQuota";
import { show } from "./actions";
import { RefreshQuotas } from "./QuotaPanel";
import { AgentIcon } from "./ui";
import "./contextUsage.css";

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const tokens = new Intl.NumberFormat("zh-CN");
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });

export function AccountWarning({ quota }: { quota: AgentQuota }) {
  const details = useId();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const summary = accountSummary(quota);
  if (!summary?.warning) return null;

  const provider = agentNames[quota.providerId];
  const { bucket, warning, exhausted, value, remaining, level } = summary;
  const label = provider + " 账户" + warning;
  const resetCountdown = bucket?.resetAt ? countdown(bucket.resetAt, now) : "";
  const fetchedRel = formatRelativeFetched(quota.fetchedAt, now);
  return <>
    <button type="button" className="account-warning" data-exhausted={exhausted}
      popoverTarget={details} title={label} aria-label={label} onMouseDown={e => e.preventDefault()}>
      <Wallet aria-hidden="true"/><span>{warning}</span>
    </button>
    <div popover="auto" id={details} className="usage-details account-details" role="group" aria-label="账户余额与额度详情">
      <header>
        <span className="account-title">
          <AgentIcon id={quota.providerId} size={14}/>
          <strong>{provider} 账户</strong>
          {quota.planType && <span className="account-plan">{quota.planType}</span>}
        </span>
        <b>{exhausted ? warning : "额度不足"}</b>
      </header>
      <div className="account-metric">{[bucket?.label, value].filter(Boolean).join(" · ")}</div>
      {remaining != null && (
        <div className="account-meter" data-level={level} aria-hidden="true">
          <div style={{ width: remaining + "%" }}/>
        </div>
      )}
      {bucket?.resetAt && (
        <div className="account-reset">
          重置时间{" "}
          <time dateTime={bucket.resetAt} title={new Date(bucket.resetAt).toLocaleString()}>
            {Date.parse(bucket.resetAt) > now ? `${resetCountdown}后重置` : resetCountdown}
          </time>
        </div>
      )}
      <p>账户余额与额度由该账户的所有会话共享。</p>
      <p>
        上次查询{" "}
        <time dateTime={quota.fetchedAt} title={new Date(quota.fetchedAt).toLocaleString()}>
          {fetchedRel || new Date(quota.fetchedAt).toLocaleString()}
        </time>
      </p>
      <div className="account-actions">
        <RefreshQuotas label="刷新额度" keepFocus/>
        <button type="button" className="quota-action" onMouseDown={e => e.preventDefault()}
          onClick={() => show({ type: "settings", page: "providers" })}>
          <Settings size={12} aria-hidden="true"/>账户设置
        </button>
      </div>
    </div>
  </>;
}

export function ContextUsage({ session }: { session: AgentSessionRecord }) {
  const details = useId();
  const reading = session.contextUsage;
  const usage = reading && contextUsage(reading.usedTokens, reading.windowTokens, reading.estimated);
  if (!usage || session.surface !== "chat") return null;

  const { usedTokens, windowTokens, estimated } = usage;
  const ratio = usedTokens / windowTokens;
  const share = ratio > 0 && ratio < 0.001 ? "<0.1%" : percent.format(ratio);
  const label = `上下文${estimated ? "（估算）" : ""}已用 ${tokens.format(usedTokens)} / ${tokens.format(windowTokens)} token，${share}`;
  const source = !estimated ? "按最近一次模型请求上报的用量显示。"
    : session.providerId === "claude" || session.providerId === "pi"
      ? "按主对话最近一次回复的输入、缓存读写和输出估算。"
      : "按智能体最近一次上报的上下文用量估算。";

  return <>
    <button type="button" className="context-usage" popoverTarget={details} title={label} aria-label={label}
      data-critical={ratio >= .9} onMouseDown={e => e.preventDefault()}>
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2}>
        <circle cx={8} cy={8} r={7} opacity={.25}/>
        <circle cx={8} cy={8} r={7} pathLength={100} strokeDasharray={`${Math.min(1, ratio) * 100} 100`}
          transform="rotate(-90 8 8)"/>
      </svg>
      <span className="usage-name">上下文</span>{estimated && "估算"}
      <span>{compact.format(usedTokens)} / {compact.format(windowTokens)}</span>
    </button>
    <div popover="auto" id={details} className="usage-details" role="group" aria-label="上下文用量详情">
      <header><strong>上下文用量{estimated && "（估算）"}</strong>{share}</header>
      <progress max={windowTokens} value={Math.min(windowTokens, usedTokens)} aria-label={label}/>
      <div>已用 {tokens.format(usedTokens)} / {tokens.format(windowTokens)} token</div>
      <p>{source}不含草稿和待发消息。</p>
    </div>
  </>;
}
