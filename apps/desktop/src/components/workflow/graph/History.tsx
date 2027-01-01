import { useEffect, useState } from "react";
import { CornerDownRight, History, RotateCcw, Split } from "lucide-react";
import type { FlowCommandResultMap, WorkflowAttempt, WorkflowForkRequest } from "@flow/shared";
import { useFlowStore } from "../../../store/useFlowStore";
import { duration, resultLabel, resultTone, shortId, statusLabel, when } from "./presentation";

interface Page { key: string; entries: WorkflowAttempt[]; next?: string; error?: string }

// Fetch independently of the first history page. A reused input can be many runs old.
export function useAttempt(workflowId: string, attemptId?: string, status?: string) {
  const dispatch = useFlowStore(s => s.dispatchCommand);
  const [result, setResult] = useState<{ key: string; data?: FlowCommandResultMap["workflow.attempt.get"]; error?: string }>();
  const key = [workflowId, attemptId, status].join(":");
  useEffect(() => {
    if (!attemptId) return;
    const controller = new AbortController();
    void dispatch({ type: "workflow.attempt.get", workflowId, attemptId }, controller.signal)
      .then(data => { if (!controller.signal.aborted) setResult({ key, data }); })
      .catch(error => { if (!controller.signal.aborted) setResult({ key, error: String(error) }); });
    return () => controller.abort();
  }, [dispatch, key, workflowId, attemptId]);
  return result?.key === key ? result : undefined;
}

export function useNodeHistory(workflowId: string, nodeId: string | undefined, updated: string) {
  const dispatch = useFlowStore(s => s.dispatchCommand);
  const [page, setPage] = useState<Page>();
  const key = workflowId + ":" + nodeId;
  useEffect(() => {
    if (!nodeId) return;
    const controller = new AbortController();
    void dispatch({ type: "workflow.history.list", workflowId, nodeId }, controller.signal).then(data => {
      if (!controller.signal.aborted) setPage({ key, entries: data.attempts, next: data.next });
    }).catch(error => {
      if (!controller.signal.aborted) setPage({ key, entries: [], error: String(error) });
    });
    return () => controller.abort();
  }, [dispatch, key, workflowId, nodeId, updated]);
  const next = page?.key === key ? page.next : undefined;
  const more = !next || !nodeId ? undefined : async () => {
    const data = await dispatch({ type: "workflow.history.list", workflowId, nodeId, beforeId: next });
    setPage(old => old?.key === key && old.next === next ? { key, entries: [...old.entries, ...data.attempts], next: data.next } : old);
  };
  return { entries: page?.key === key ? page.entries : [], error: page?.key === key ? page.error : undefined, more };
}

export interface HistoryProps {
  entries: WorkflowAttempt[];
  currentId?: string;
  inspected?: WorkflowAttempt;
  inspect: (attempt?: WorkflowAttempt) => void;
  more?: () => void;
}

export function HistoryList({ entries, currentId, inspected, inspect, more }: HistoryProps) {
  return <div className="fg-history">
    {entries.length === 0 && <p>暂无执行记录。预览和复用不会新增记录。</p>}
    {entries.map(a => <button key={a.id} className={a.id === inspected?.id ? "active" : ""} onClick={() => inspect(a)}>
      <div className="fg-inline"><b>{shortId(a.id)}</b> v{a.workflowVersion}
        <span className="fg-space"/><span className={resultTone(a)}>{resultLabel(a)}</span></div>
      <small>{when(a.startedAt)} · {duration(a)}</small>
      <small>{a.id === currentId ? "当前 · " : ""}{a.type.id} · {a.revision}</small>
      {a.error && <span className="danger">{a.error}</span>}
    </button>)}
    {more && <button onClick={more}>加载更早记录</button>}
  </div>;
}

export function AttemptStrip({ label, entries, currentId, inspected, inspect, more, fork, disabled, error }:
  HistoryProps & { label: string; fork: (fork: WorkflowForkRequest) => void; disabled: boolean; error?: string }) {
  const restore = inspected?.status === "completed" && !inspected.decision;
  return <section className="fg-strip" aria-label="节点版本">
    <div className="fg-strip-label"><small><History size={13}/>节点版本</small><b>{label}</b>
      {inspected && inspected.id !== currentId && <button onClick={() => inspect()}><CornerDownRight size={12}/>返回当前</button>}</div>
    <div className="fg-attempts">
      {!entries.length && <span>{error ?? "运行后可查看每个版本，按 1 / 2 固定到双屏。"}</span>}
      {entries.map(a => <button key={a.id} data-attempt-id={a.id} aria-pressed={inspected?.id === a.id}
        title={when(a.startedAt) + " · " + statusLabel[a.status] + " · " + duration(a)} onClick={() => inspect(a)}>
        <span className="fg-inline"><b>{shortId(a.id)}</b> v{a.workflowVersion}<span className="fg-space"/>{a.id === currentId ? "当前" : ""}</span>
        <span className={resultTone(a)}>{resultLabel(a)}</span>
        <small>{a.outputs[0]?.summary || a.error || when(a.startedAt)}</small>
      </button>)}
      {more && <button onClick={more}>更早记录</button>}
    </div>
    {inspected && <div className="fg-strip-actions">
      {restore && <button disabled={disabled} onClick={() => fork({ attemptId: inspected.id, mode: "after" })}><Split/>从此结果继续</button>}
      <button disabled={disabled} onClick={() => fork({ attemptId: inspected.id, mode: "before" })}><RotateCcw/>回到执行前</button>
    </div>}
  </section>;
}
