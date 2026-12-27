import { useId } from "react";
import { contextUsage, type AgentSessionRecord } from "@flow/shared";
import "./contextUsage.css";

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const tokens = new Intl.NumberFormat("zh-CN");
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });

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
