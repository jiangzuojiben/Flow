import { useEffect, useMemo, useState } from "react";
import {
  Activity, Camera, Check, ChevronDown, ChevronRight, File, FilePlus, Files, Folder, FolderOpen, GitBranch,
  FileDiff, GitCommitHorizontal, Pencil, RefreshCw, Search, X,
} from "lucide-react";
import type { WorkspaceMatch, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, newFile, notice, openDiff, openFile, report, show, useDiffTarget } from "./actions";
import { useDesk } from "./desk";
import { IconButton } from "./ui";
import { ChatTarget } from "./ChatTarget";
import { GitHistory, GitScopePicker, type GitScope } from "./GitHistory";
import { sectionFor } from "./patchRows";
import { useFiles } from "./useFiles";
import { draftReview, locationLabel, removeNote, useReviews } from "./review";

type Tree = { name: string; path: string; children: Map<string, Tree> };
function makeTree(paths: string[]) {
  const root = new Map<string, Tree>();
  for (const path of paths) {
    let level = root;
    const parts = path.split("/");
    let full = "";
    for (const name of parts) {
      full = full ? full + "/" + name : name;
      let child = level.get(name);
      if (!child) {
        child = { name, path: full, children: new Map() };
        level.set(name, child);
      }
      level = child.children;
    }
  }
  return root;
}

function Branch({ tree, wtId, level = 0, filter }: { tree: Map<string, Tree>; wtId: string; level?: number; filter: boolean }) {
  const [expanded, setExpanded] = useState<string[]>([]);
  const [limit, setLimit] = useState(220);
  const sorted = useMemo(() => [...tree.values()].sort((a, b) =>
    Number(!!b.children.size) - Number(!!a.children.size) || a.name.localeCompare(b.name)), [tree]);
  return <>{sorted.slice(0, limit).map(({ name, path, children }) => {
    const dir = children.size > 0;
    const open = filter || expanded.includes(path);
    return <div key={path}>
      <button className="file-row" style={{ paddingLeft: 10 + level * 13 }} title={path}
        aria-expanded={dir ? open : undefined}
        onClick={() => {
          if (!dir) openFile(wtId, path);
          else setExpanded(open ? expanded.filter(x => x !== path) : [...expanded, path]);
        }}>
        {dir ? open ? <><ChevronDown/><FolderOpen/></> : <><ChevronRight/><Folder/></> : <><span style={{ width: 13 }}/><File/></>}
        <span className="truncate">{name}</span>
      </button>
      {dir && open && <Branch tree={children} wtId={wtId} level={level + 1} filter={filter}/>}
    </div>;
  })}
    {sorted.length > limit && <button className="file-row" onClick={() => setLimit(n => n + 220)}>显示更多…</button>}
  </>;
}

function Explorer({ wt, refresh }: { wt: WorktreeRecord; refresh: number }) {
  const { paths, loading, error, truncated } = useFiles(wt.id, refresh);
  const [query, setQuery] = useState("");
  const tree = useMemo(() => makeTree(!query ? paths :
    paths.filter(p => p.toLowerCase().includes(query.toLowerCase())).slice(0, 500)), [paths, query]);
  return <>
    <div className="filter-input"><Search size={14}/><input value={query} aria-label="筛选文件" placeholder="筛选文件"
      onChange={e => setQuery(e.target.value)}/></div>
    <div className="inspector-scroll">
      {tree.size ? <Branch tree={tree} wtId={wt.id} filter={Boolean(query)}/> :
        <p className="empty-note">{loading ? "正在读取…" : error || "没有匹配的文件"}</p>}
      {truncated && <p className="empty-note">仅列出前 20,000 个文件</p>}
    </div>
  </>;
}

function ContentSearch({ wt, refresh }: { wt: WorktreeRecord; refresh: number }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<WorkspaceMatch[]>([]);
  const [state, setState] = useState("");
  useEffect(() => {
    setResults([]);
    setState(query.trim() ? "正在搜索…" : "");
    if (!query.trim()) return;
    let stale = false;
    const timer = setTimeout(() => {
      flow().dispatchCommand({ type: "files.search", worktreeId: wt.id, query }).then(({ matches, truncated }) => {
        if (stale) return;
        setResults(matches);
        setState(`${matches.length} 个匹配项${truncated ? " · 部分结果" : ""}`);
      }).catch(e => { if (!stale) setState(e.message); });
    }, 300);
    return () => { clearTimeout(timer); stale = true; };
  }, [wt.id, query, refresh]);
  return <>
    <div className="filter-input"><Search size={14}/><input autoFocus value={query} aria-label="搜索文件内容" placeholder="搜索文件内容"
      onChange={e => setQuery(e.target.value)}/></div>
    {state && <p className="result-count">{state}</p>}
    <div className="inspector-scroll">{results.map(match =>
      <button className="match-row" title={match.path} key={match.path + ":" + match.line}
        onClick={() => openFile(wt.id, match.path, match.line)}>
        <span className="truncate">{match.path} · {match.line}</span><code className="truncate">{match.preview}</code>
      </button>)}</div>
  </>;
}

function ReviewList({ wtId }: { wtId: string }) {
  const notes = useReviews(s => s.notes).filter(n => n.wtId === wtId);
  if (!notes.length) return null;
  return <div className="review-list">
    <div className="inspector-title"><strong>评审意见 · {notes.length}</strong>
      <button className="secondary" onClick={() => draftReview(wtId)}>带入新聊天</button>
      <ChatTarget wtId={wtId} choose={tab => draftReview(wtId, tab)}/>
    </div>
    {notes.map(note => <div className="row" key={note.id}>
      <button className="match-row" title={note.text} onClick={() => {
        if (!note.side) return openFile(wtId, note.path, note.from);
        useReviews.setState({ reveal: note.id });
        openDiff(wtId, note.path);
      }}>
        <span className="truncate">{locationLabel(note)}</span><small className="truncate">{note.text}</small>
      </button>
      <IconButton label="编辑评审意见" onClick={() => show({ type: "review", scope: note, edit: note })}><Pencil size={13}/></IconButton>
      <IconButton label="移除评审意见" onClick={() => removeNote(note.id)}><X/></IconButton>
    </div>)}
  </div>;
}

function WorkingChanges({ wt, viewBranch }: { wt: WorktreeRecord; viewBranch: () => void }) {
  const diff = useFlowStore(s => s.activeDiff);
  const loading = useFlowStore(s => s.diffLoading);
  const [current, setCurrent] = useState("");
  const target = useDiffTarget(s => s.target);
  useEffect(() => {
    if (target?.wtId !== wt.id) return;
    setCurrent(target.path);
    useDiffTarget.setState({ target: undefined });
    void flow().refreshDiff(wt.id);
  }, [target, wt.id]);
  const selected = diff?.changedFiles.find(f => f.path === current);
  const output = selected ? sectionFor(diff!.unifiedDiff, selected.path) : diff?.unifiedDiff;
  const lines = output?.split("\n", 3001);
  const checkpoint = async () => {
    const result = await flow().dispatchCommand({ type: "worktree.checkpoint", worktreeId: wt.id, label: "手动检查点" });
    notice("已创建检查点 · " + result.commitSha.slice(0, 8));
  };
  if (wt.baseCommit === "NONE") return <div className="empty-note">此文件夹未使用 Git。</div>;
  return <>
    <div className="git-summary">
      <GitBranch size={13}/><span className="truncate" title={wt.branch + " · " + (diff?.headCommit ?? "")}>
        {wt.branch} · {diff?.headCommit === "UNBORN" ? "首次提交前" :
          (diff?.headCommit.slice(0, 7) ?? "…") + " → 工作区"}
      </span>
      <button className="commit-trigger" onClick={() => show({ type: "commit", wt })}><GitCommitHorizontal size={14}/>暂存与提交</button>
      <IconButton label="创建 Git 检查点" title="创建检查点，不改变分支和暂存区" onClick={() => report(checkpoint())}><Camera/></IconButton>
    </div>
    {diff?.changedFiles.length ? <>
      <div className="change-list">
        <button className="file-row" aria-pressed={!selected} onClick={() => setCurrent("")}>全部更改 ({diff.changedFiles.length})</button>
        {diff.changedFiles.map(file => <button className="file-row" aria-pressed={current === file.path}
          title={file.path} key={file.path} onClick={() => setCurrent(file.path)}
          onDoubleClick={() => openDiff(wt.id, file.path)}>
          <code className={file.status === "D" ? "minus" : "plus"}>{file.status}</code>
          <span className="truncate">{file.path}</span>
          <small className="plus">+{file.additions}</small><small className="minus">−{file.deletions}</small>
        </button>)}
      </div>
      <div className="change-actions">
        <button className="file-row open-file" onClick={() => openDiff(wt.id, (selected ?? diff.changedFiles[0]).path)}>
          <FileDiff/>对照与评审
        </button>
        {selected && selected.status !== "D" && <button className="file-row open-file" onClick={() => openFile(wt.id, selected.path)}>
          <File/>在编辑器中打开
        </button>}
      </div>
      <div key={current} className="diff-output inspector-scroll">
        {output ? lines?.slice(0, 3000).map((line, i) =>
          <div key={i} className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" :
            line.startsWith("@@") ? "chunk" : line.startsWith("diff --git") ? "diff-file" : ""}>{line || " "}</div>)
          : <div className="empty-note">没有可显示的文本差异</div>}
        {(diff.truncated || (lines && lines.length > 3000)) && <div className="empty-note">仅显示部分差异，可在终端查看全部更改。</div>}
      </div>
    </> : <div className="empty-note">
      {loading && !diff ? "正在获取变更…" : !diff ? "暂时无法读取 Git 变更" :
        diff.error || (diff.headCommit === "MISSING" ? "工作区目录不存在" : diff.headCommit === "UNBORN" ? "仓库尚未提交" :
          <><Check size={15}/> 工作区没有更改</>)}
      {diff?.isClean && !wt.isMainCheckout && diff.headCommit !== wt.baseCommit &&
        <button className="history-more" onClick={viewBranch}>查看工作树已提交的变更</button>}
    </div>}
  </>;
}

function Events() {
  const events = useFlowStore(s => s.snapshot.recentEvents);
  return <div className="inspector-scroll">
    {events.map(event => <details className="event" key={event.id}>
      <summary>{event.type}<time>{new Date(event.createdAt).toLocaleTimeString()}</time></summary>
      <pre>{JSON.stringify(event.payload, null, 2)}</pre>
    </details>)}
    {!events.length && <div className="empty-note">暂无运行时事件</div>}
  </div>;
}

const tabs = [
  { id: "files", label: "资源管理器", icon: Files },
  { id: "search", label: "搜索", icon: Search },
  { id: "diff", label: "源代码管理", icon: GitBranch },
  { id: "events", label: "事件", icon: Activity },
] as const;

export function Inspector({ wt }: { wt: WorktreeRecord }) {
  const panel = useDesk(s => s.prefs.panel);
  const [refresh, setRefresh] = useState(0);
  const [scope, setScope] = useState<GitScope>("uncommitted");
  const target = useDiffTarget(s => s.target);
  useEffect(() => {
    if (target?.wtId === wt.id) setScope("uncommitted");
  }, [target, wt.id]);
  const label = tabs.find(t => t.id === panel)!.label;
  return <aside className="inspector" aria-label="右侧边栏">
    <div className="panel-tabs title-drag native-inset">
      {tabs.map(({ id, label, icon: Icon }) =>
        <IconButton label={label} key={id} aria-pressed={panel === id} onClick={() => desk().showPanel(id, false)}>
          <Icon/>
        </IconButton>)}
    </div>
    <div className="inspector-title">
      <strong>{label}</strong>
      {panel === "files" && <IconButton label="新建文件" onClick={() => newFile()}><FilePlus/></IconButton>}
      {panel !== "events" && <IconButton label={"刷新" + label} onClick={() => {
        if (panel === "diff" && scope === "uncommitted") void flow().refreshDiff(wt.id);
        else setRefresh(n => n + 1);
      }}><RefreshCw/></IconButton>}
      <IconButton label="关闭右侧边栏" onClick={() => desk().configure({ rightOpen: false })}><X/></IconButton>
    </div>
    {panel === "files" && <Explorer wt={wt} refresh={refresh}/>}
    {panel === "search" && <ContentSearch wt={wt} refresh={refresh}/>}
    {panel === "diff" && <>
      {wt.baseCommit !== "NONE" && <GitScopePicker scope={scope} select={next => {
        if (next === "uncommitted" && scope !== next) void flow().refreshDiff(wt.id);
        setScope(next);
      }}/>}
      {scope === "uncommitted" || wt.baseCommit === "NONE" ? <>
        <ReviewList wtId={wt.id}/>
        <WorkingChanges wt={wt} viewBranch={() => setScope("branch")}/>
      </> : <GitHistory wt={wt} scope={scope} refresh={refresh}/>}
    </>}
    {panel === "events" && <Events/>}
  </aside>;
}
