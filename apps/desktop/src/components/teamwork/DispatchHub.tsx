import { useEffect, useRef, useState } from "react";
import { FilePenLine, FolderGit2, GitFork, Plus, Search, UsersRound } from "lucide-react";
import { dispatchActive, dispatchCounts, dispatchLabels, type DispatchSummary, type WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { flow } from "../../workbench/actions";
import { relativeTime } from "../../workbench/ui";
import { DispatchComposer } from "./DispatchComposer";
import { DispatchRun } from "./DispatchRun";
import { addDispatchDraft, selectDispatch, useDispatchDesk } from "./dispatchDesk";
import { newDispatch, reviewDraft, taskSpec } from "./dispatchPlan";
import "./dispatch.css";

export function DispatchHub({ worktree }: { worktree: WorktreeRecord }) {
  const { projectId } = worktree;
  const connected = useFlowStore(s => !!s.socketSnapshot);
  const snap = useFlowStore(s => s.snapshot);
  const drafts = useDispatchDesk(s => s.drafts).filter(d => d.projectId === projectId);
  const selected = useDispatchDesk(s => s.selected[projectId]);
  const [history, setHistory] = useState<DispatchSummary[]>([]);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState<"all" | "active" | "failed">("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    if (searchOpen) searchInput.current?.focus();
  }, [searchOpen]);
  useEffect(() => {
    if (!connected) return;
    const abort = new AbortController();
    void flow().dispatchCommand({ type: "team.tasks.history", projectId }, abort.signal).then(({ runs }) => {
      if (abort.signal.aborted) return;
      setHistory(runs);
      setLoading(false);
      setError("");
      const state = useDispatchDesk.getState();
      if (!runs.length && !state.selected[projectId] && !state.drafts.some(d => d.projectId === projectId))
        addDispatchDraft(reviewDraft(worktree, flow().snapshot));
    }, err => {
      if (abort.signal.aborted) return;
      setLoading(false);
      setError(err instanceof Error ? err.message : String(err));
    });
    return () => abort.abort();
  }, [connected, projectId]);

  // WebSocket snapshots contain the active and most recent runs. The project
  // history fills in older records without copying their detailed results.
  const byId = new Map(history.map(r => [r.id, r]));
  for (const r of snap.dispatches ?? []) if (r.projectId === projectId && (byId.get(r.id)?.revision ?? 0) <= r.revision)
    byId.set(r.id, r);
  const runs = [...byId.values()].sort((a, b) => Number(dispatchActive(b.state)) - Number(dispatchActive(a.state)) ||
    b.updatedAt.localeCompare(a.updatedAt));
  const current = selected ?? drafts[0]?.id ?? runs[0]?.id;
  useEffect(() => {
    // Reordering the rail on a worker update must not replace the open detail.
    if (current && !useDispatchDesk.getState().selected[projectId]) selectDispatch(projectId, current);
  }, [current, projectId]);
  const draft = drafts.find(d => d.id === current);
  const matches = (title: string) => title.toLowerCase().includes(query.toLowerCase().trim());
  const visible = runs.filter(r => matches(r.title) && (filter === "all" ||
    (filter === "active" ? dispatchActive(r.state) : r.tasks.some(t => ["failed", "blocked", "canceled"].includes(t.state)))));
  const visibleDrafts = drafts.filter(d => filter === "all" && matches(d.plan.title || "未命名分派"));
  const add = (preset: boolean) => {
    setQuery("");
    setFilter("all");
    addDispatchDraft(preset ? reviewDraft(worktree, snap) : newDispatch(worktree, [taskSpec(), taskSpec()]));
  };
  return <section className="dispatch-hub" aria-label="任务分派">
    <aside className="dispatch-sidebar">
      <div className="dispatch-new">
        <button className="secondary" onClick={() => add(false)}><Plus size={14}/>新建分派</button>
        <button className="dispatch-subtle" onClick={() => add(true)} title="两项独立分析，完成后交给主管汇总">
          <UsersRound size={14}/>并行评审</button>
      </div>
      <button className="dispatch-search-toggle" aria-label="搜索与筛选分派" title="搜索与筛选分派"
        aria-expanded={searchOpen || !!query || filter !== "all"}
        onClick={() => {
          if (query || filter !== "all" || searchOpen) {
            setQuery("");
            setFilter("all");
            setSearchOpen(false);
          } else setSearchOpen(true);
        }}><Search size={14}/></button>
      <div className="dispatch-search" data-open={searchOpen || !!query || filter !== "all"}>
        <Search size={14}/><input ref={searchInput} type="search" aria-label="搜索分派" value={query}
          onChange={e => setQuery(e.target.value)} placeholder="搜索分派"/>
        <select aria-label="筛选分派" value={filter} onChange={e => setFilter(e.target.value as typeof filter)}>
          <option value="all">全部</option><option value="active">进行中</option><option value="failed">未完成</option>
        </select>
      </div>
      <div className="dispatch-history" aria-label="本项目分派记录">
        {visibleDrafts.map(d => <button key={d.id} aria-current={current === d.id} onClick={() => selectDispatch(projectId, d.id)}>
          <span><FilePenLine size={14}/><strong>{d.plan.title || "未命名分派"}</strong></span>
          <small>{d.starting ? "正在启动" : "草稿"} · {d.plan.tasks.length} 项任务</small>
        </button>)}
        {visible.map(r => {
          const counts = dispatchCounts(r);
          const attention = snap.agentApprovals?.some(a => r.tasks.some(t => t.sessionId === a.sessionId && t.state === "running"));
          return <button key={r.id} aria-current={current === r.id} onClick={() => selectDispatch(projectId, r.id)}>
            <span><GitFork data-state={attention ? "attention" : r.state} size={14}/><strong>{r.title}</strong></span>
            <small><span data-state={attention ? "attention" : r.state}>{attention ? "待处理" : dispatchLabels[r.state]}</span>
              {counts.succeeded}/{counts.total}<time>{relativeTime(r.updatedAt)}</time></small>
          </button>;
        })}
        {!visibleDrafts.length && !visible.length && <p>{error || (loading ? "正在读取…" : "暂无匹配的分派")}</p>}
      </div>
    </aside>
    <div className="dispatch-panel">
      {draft ? <DispatchComposer key={draft.id} draft={draft}/> : current
        ? <DispatchRun key={current} runId={current} revision={byId.get(current)?.revision}/>
        : <div className="dispatch-empty"><FolderGit2 size={32}/>
          <h2>任务分派</h2><p>{loading ? "正在读取本项目记录…" : "为每项任务选择执行者，设置依赖并跟踪结果。"}</p>
          <button className="secondary" onClick={() => add(false)}>新建分派</button></div>}
    </div>
  </section>;
}
