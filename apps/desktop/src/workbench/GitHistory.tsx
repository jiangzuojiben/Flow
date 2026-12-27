import { useEffect, useMemo, useRef, useState } from "react";
import { GitBranch, GitCommitHorizontal, GitGraph, LockKeyhole, Search } from "lucide-react";
import type { GitComparison, GitHistoryPage, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { flow } from "./actions";
import { historyGraph, matchesCommit } from "./historyGraph";
import { HistoryFiles } from "./HistoryFiles";
import "./gitHistory.css";

const scopes = [
  { id: "uncommitted", label: "未提交改动" },
  { id: "branch", label: "分支差异" },
  { id: "commit", label: "指定提交" },
] as const;
export type GitScope = typeof scopes[number]["id"];

export function GitScopePicker({ scope, select }: { scope: GitScope; select: (s: GitScope) => void }) {
  return <div role="group" aria-label="变更范围" className="scope-tabs git-scopes">
    {scopes.map(s => <button key={s.id} aria-pressed={scope === s.id} onClick={() => select(s.id)}>
      {s.id === "commit" && <GitGraph size={13}/>}{s.label}
    </button>)}
  </div>;
}

const colors = ["#8fbdfa", "#d5a6f7", "#87d8ba", "#f3bc88", "#ef9ab0"];
const laneColor = (n: number) => colors[n % colors.length];
const x = (column: number) => column * 12 + 9;

function GraphRow({ row, width, head }: {
  row: ReturnType<typeof historyGraph>["rows"][number]; width: number; head: boolean;
}) {
  const color = laneColor(row.color);
  const cx = x(row.column);
  const size = x(width) - 3;
  return <svg aria-hidden="true" width={size} height={42} viewBox={`0 0 ${size} 42`} preserveAspectRatio="none">
    {row.through.map(edge => <path key={edge.from} fill="none" stroke={laneColor(edge.color)}
      d={`M${x(edge.from)} 0 C${x(edge.from)} 24 ${x(edge.to)} 18 ${x(edge.to)} 42`}/>)}
    {row.incoming && <path stroke={color} d={`M${cx} 0 V21`}/>}
    {row.outgoing.map(edge => <path key={edge.to} fill="none" stroke={laneColor(edge.color)}
      d={`M${cx} 21 C${x(edge.to)} 21 ${x(edge.to)} 32 ${x(edge.to)} 42`}/>)}
    <circle cx={cx} cy="21" r={head ? 5 : 3.5} stroke={color} strokeWidth="1.5"
      fill={row.outgoing.length > 1 ? "var(--frame)" : color}/>
    {head && <circle cx={cx} cy="21" r="1.7" fill={row.outgoing.length > 1 ? color : "var(--frame)"}/>}
  </svg>;
}

function CommitGraph({ page, selected, select, more, loading }: {
  page: GitHistoryPage; selected: string; select: (sha: string) => void; more: () => void; loading: boolean;
}) {
  const [query, setQuery] = useState("");
  const graph = useRef<HTMLDivElement>(null);
  const { rows, width } = useMemo(() => historyGraph(page.commits), [page.commits]);
  const labels = useMemo(() => {
    const refs = new Map<string, string[]>();
    for (const branch of page.branches) {
      const name = branch.ref.replace(/^refs\/(heads|remotes)\//, "");
      const names = refs.get(branch.sha) ?? [];
      names.push(name);
      refs.set(branch.sha, names);
    }
    return refs;
  }, [page.branches]);
  const filter = query.trim();
  const visible = filter ? rows.filter(row => matchesCommit(row.commit, filter)) : rows;
  const sha = /^[0-9a-f]{7,64}$/i.test(filter) ? filter.toLowerCase() : "";
  const matches = rows.filter(row => row.commit.sha.startsWith(selected));
  const active = matches.length === 1 ? matches[0].commit.sha : undefined;
  useEffect(() => {
    const list = graph.current;
    const button = list?.querySelector('[aria-pressed="true"]');
    if (!button || !list) return;
    const observer = new ResizeObserver(() => button.scrollIntoView({ block: "nearest" }));
    observer.observe(list);
    return () => observer.disconnect();
  }, [active, filter]);
  const open = () => {
    if (sha) select(sha);
    else if (visible.length === 1) select(visible[0].commit.sha);
  };
  return <>
    <div className="filter-input"><Search size={13}/>
      <input aria-label="筛选提交" placeholder="说明、作者或提交哈希" value={query}
        onChange={e => setQuery(e.target.value)} onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") open();
          if (e.key === "Escape") setQuery("");
          if (e.key === "ArrowDown") graph.current?.querySelector("button")?.focus();
        }}/>
      {sha && <button onClick={open}>查看提交</button>}
    </div>
    <div className="history-graph" role="group" aria-label="提交图" ref={graph}
      onKeyDown={e => {
        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
        const row = (e.target as HTMLElement).closest("button");
        const next = e.key === "ArrowUp" ? row?.previousElementSibling : row?.nextElementSibling;
        if (next instanceof HTMLButtonElement) { e.preventDefault(); next.focus(); }
      }}>
      {visible.map(row => {
        const { commit: c } = row;
        const isHead = c.sha === page.headCommit;
        const names = labels.get(c.sha) ?? [];
        const subject = c.subject || "（无提交说明）";
        return <button key={c.sha} className="history-commit" aria-pressed={c.sha === active}
          title={[subject, c.sha, ...names, c.author, c.date, ...c.parents].join("\n")} onClick={() => select(c.sha)}>
          {filter ? <GitCommitHorizontal size={15}/> : <GraphRow row={row} width={width} head={isHead}/>}
          <span>
            <span className="truncate">
              {isHead ? <b>HEAD</b> : !!names.length && <b className="branch-label truncate">{names[0]}</b>}{subject}
            </span>
            <small><code>{c.sha.slice(0, 8)}</code><span className="truncate">{c.author}</span>
              <time dateTime={c.date}>{c.date.slice(0, 10)}</time></small>
          </span>
        </button>;
      })}
      {!visible.length && <p className="menu-note">已载入的历史中没有匹配项</p>}
      {page.hasMore && <button className="history-more" onClick={more} disabled={loading}>
        {loading ? "正在读取…" : "加载更早的提交"}
      </button>}
    </div>
  </>;
}

function comparisonBases(wt: WorktreeRecord, page: GitHistoryPage) {
  const refs = page.branches.filter(b => !page.branch || b.ref !== "refs/heads/" + page.branch)
    .map(b => ({ ref: b.ref, label: b.ref.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\//, "远程 · ") }));
  if (!wt.isMainCheckout) refs.unshift({ ref: "", label: "工作树起点 · " + wt.baseCommit.slice(0, 8) });
  return refs;
}

export function GitHistory({ wt, scope, refresh }: {
  wt: WorktreeRecord; scope: GitComparison["kind"]; refresh: number;
}) {
  const head = useFlowStore(s => s.activeDiff?.headCommit);
  const [page, setPage] = useState<GitHistoryPage>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [base, setBase] = useState<string>();
  const [sha, setSha] = useState("");
  const sequence = useRef(0);
  const read = async (previous?: GitHistoryPage) => {
    const id = ++sequence.current;
    setError("");
    setLoading(true);
    if (!previous) setPage(undefined);
    try {
      const next = await flow().dispatchCommand({
        type: "worktree.history", worktreeId: wt.id,
        offset: previous?.commits.length, headCommit: previous?.headCommit ?? undefined,
      });
      if (id === sequence.current) setPage(previous ? { ...next, commits: [...previous.commits, ...next.commits] } : next);
    } catch (e) {
      if (id === sequence.current) setError(e instanceof Error ? e.message : "无法读取提交历史。");
    } finally {
      if (id === sequence.current) setLoading(false);
    }
  };
  useEffect(() => {
    void read();
    return () => { sequence.current++; };
  }, [wt.id, head, refresh]);

  if (!page) return <div className="empty-note">{error || "正在读取提交历史…"}
    {error && <button className="history-more" onClick={() => void read()}>重试</button>}
  </div>;
  if (!page.headCommit) return <div className="empty-note">仓库尚未提交</div>;
  const bases = comparisonBases(wt, page);
  const baseRef = bases.find(b => b.ref === base)?.ref ?? (!wt.isMainCheckout ? "" :
    bases.find(b => b.ref === "refs/heads/main" || b.ref === "refs/heads/master")?.ref ??
    bases.find(b => b.ref === "refs/remotes/origin/main" || b.ref === "refs/remotes/origin/master")?.ref ?? bases[0]?.ref);
  const selected = sha || page.headCommit;
  const comparison: GitComparison = scope === "branch" ? { kind: scope, baseRef: baseRef || null }
    : { kind: scope, sha: selected };
  return <>
    <div className="git-summary history-summary">
      <GitBranch size={13}/><span className="truncate" title={page.headCommit}>{page.branch || "分离的 HEAD"}</span>
      <LockKeyhole size={12}/>只读
    </div>
    {scope === "branch" ? (bases.length ? <label className="history-base">对比分支
      <select value={baseRef} onChange={e => setBase(e.target.value)}>
        {bases.map(b => <option value={b.ref} key={b.ref}>{b.label}</option>)}
      </select>
    </label> : <div className="empty-note">没有其他可对比的本地或远程跟踪分支。</div>) :
      <CommitGraph page={page} selected={selected} select={setSha} more={() => void read(page)} loading={loading}/>}
    {error && <p className="menu-note" role="alert">{error}<button onClick={() => void read()}>刷新</button></p>}
    {(scope === "commit" || bases.length > 0) && <HistoryFiles key={JSON.stringify(comparison)}
      worktreeId={wt.id} scope={comparison}/>}
  </>;
}
