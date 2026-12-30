import { memo, useEffect, useState } from "react";
import { Hand, LoaderCircle, WifiOff } from "lucide-react";
import { agentNames, describeProgress, formatTurnDuration, progressLabels, type SessionMessageRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { useNoticeTarget } from "./notifications";
import { currentApproval } from "./sessionRequests";
import { AgentIcon } from "./ui";
import type { Details } from "./ToolActivity";

// Tick only the clock. A long answer should not rerender its markdown every second.
const Elapsed = memo(function Elapsed({ start }: { start: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <span className="turn-elapsed" role="timer" aria-live="off">{formatTurnDuration(now - Date.parse(start))}</span>;
});

export function TurnStatus({ message }: { message: SessionMessageRecord }) {
  const connected = useFlowStore(s => s.connected);
  const provider = useFlowStore(s => s.snapshot.agentSessions.find(a => a.id === message.sessionId)?.providerId);
  const target = useNoticeTarget(s => s.target);
  const pending = useFlowStore(s => currentApproval(s.snapshot, message.sessionId, target));
  const { phase, tool } = describeProgress(message);
  const stopping = phase === "stopping";
  const label = !connected ? "正在重新连接 Flow" : stopping ? progressLabels.stopping :
    pending ? (pending.questions ? "等待回答" : "等待你的审批") :
    tool?.name === "todo_list" ? "正在执行计划" : progressLabels[phase];
  const tools = message.toolEvents.filter(t => t.name !== "todo_list");
  const completed = tools.filter(t => t.status === "done").length;
  return <div className="turn-status live-turn" data-phase={phase}>
    {provider && <span className="turn-agent"><AgentIcon id={provider} size={16}/>{agentNames[provider]}</span>}
    {!connected ? <WifiOff size={14}/> : pending && !stopping ? <Hand size={14}/> :
      <LoaderCircle className="animate-spin" size={13} aria-hidden/>}
    <span className="turn-phase truncate" role="status" title={label}>{label}</span>
    {connected && !pending && !stopping && phase === "tool" && completed > 0 &&
      <span className="turn-activity truncate">已完成 {completed} 项操作</span>}
    <Elapsed start={message.createdAt}/>
  </div>;
}

export function Thinking({ message, details }: {
  message: SessionMessageRecord;
  details: Details;
}) {
  if (!message.thinking) return null;
  const recent = message.status === "streaming" && message.thinking.slice(-500).trim().split("\n").at(-1)
    ?.replace(/^\s*(?:#{1,6}\s+|\*\*)|\*\*$/g, "");
  return <details className="activity-detail thinking-detail" {...details("thinking")}>
    <summary>思考摘要{recent && <span className="truncate" title={recent}>{recent}</span>}</summary>
    <pre>{message.thinking}</pre>
  </details>;
}
