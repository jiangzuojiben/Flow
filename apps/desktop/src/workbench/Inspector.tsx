import { useEffect, useState } from "react";
import {
  Activity, Camera, Check, File, FilePlus, Files, FolderPlus, GitBranch,
  FileDiff, GitCommitHorizontal, GitMerge, RefreshCw, Search, Server, TestTubeDiagonal, X,
} from "lucide-react";
import { operationNames, type WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, newFile, notice, openDiff, openFile, openIntegration, report, show, useDiffTarget } from "./actions";
import { useDesk } from "./desk";
import { IconButton } from "./ui";
import { ReviewList } from "./ReviewList";
import { ContentSearch } from "./ContentSearch";
import { GitHistory, GitScopePicker, type GitScope } from "./GitHistory";
import { sectionFor } from "./patchRows";
import { Explorer } from "./Explorer";
import { LocalServices } from "./LocalServices";

export function WorkingChanges({ wt, viewBranch }: { wt: WorktreeRecord; viewBranch: () => void }) {
  const diff = useFlowStore(s => s.activeDiff?.worktreeId === wt.id ? s.activeDiff : undefined);
  const loading = useFlowStore(s => s.diffLoading);
  const [current, setCurrent] = useState("");
  const [query, setQuery] = useState("");
  const [match, setMatch] = useState("");
  const terms = query.trim().toLowerCase().replaceAll("\\", "/").split(/\s+/);
  const filtering = !!terms[0];
  const visible = diff?.changedFiles.filter(f => terms.every(term => f.path.toLowerCase().includes(term))) ?? [];
  const choose = filtering ? setMatch : setCurrent;
  const target = useDiffTarget(s => s.target);
  useEffect(() => {
    if (target?.wtId !== wt.id) return;
    setCurrent(target.path);
    setQuery("");
    setMatch("");
    useDiffTarget.setState({ target: undefined });
    void flow().refreshDiff(wt.id);
  }, [target, wt.id]);
  const selected = filtering ? visible.find(f => f.path === match) ?? visible[0] : visible.find(f => f.path === current);
  const output = selected ? sectionFor(diff!.unifiedDiff, selected.path) : filtering ? "" : diff?.unifiedDiff;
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
    <button className="merge-trigger" onClick={() => openIntegration(wt, !!diff?.gitOperation)}>
      <GitMerge size={14}/>工作树与合并
      <span>{diff?.gitOperation ? operationNames[diff.gitOperation] + "待处理" : "比较分支"}</span>
    </button>
    <button className="merge-trigger" onClick={() => show({ type: "delivery", worktreeId: wt.id })}>
      <TestTubeDiagonal size={14}/>测试与 PR<span>CI 与验收</span>
    </button>
    {diff?.changedFiles.length ? <>
      <div className="change-filter">
        <Search size={14}/>
        <input aria-label="筛选变更路径" placeholder="目录或文件名" value={query}
          onChange={e => { setQuery(e.target.value); setMatch(""); }}
          onKeyDown={e => {
            if (e.key === "Escape" && query) { e.stopPropagation(); setQuery(""); }
            if (e.key === "Enter" && selected && !e.nativeEvent.isComposing) openDiff(wt.id, selected.path);
          }}/>
        <span role="status">{visible.length} / {diff.changedFiles.length}</span>
        {query && <IconButton label="清除路径筛选" onClick={() => setQuery("")}><X/></IconButton>}
      </div>
      <div className="change-list">
        <button className="file-row" aria-pressed={!selected && !filtering} onClick={() => { setQuery(""); setCurrent(""); }}>全部更改 ({diff.changedFiles.length})</button>
        {visible.map(file => <button className="file-row" aria-pressed={selected?.path === file.path}
          title={file.path} key={file.path} onClick={() => choose(file.path)}
          onDoubleClick={() => openDiff(wt.id, file.path)}>
          <code className={file.status === "D" ? "minus" : "plus"}>{file.status}</code>
          <span className="truncate">{file.path}</span>
          <small className="plus">+{file.additions}</small><small className="minus">−{file.deletions}</small>
        </button>)}
      </div>
      {visible.length > 0 && <div className="change-actions">
        <button className="file-row open-file" onClick={() => openDiff(wt.id, (selected ?? diff.changedFiles[0]).path)}>
          <FileDiff/>对照与评审
        </button>
        {selected && selected.status !== "D" && <button className="file-row open-file" onClick={() => openFile(wt.id, selected.path)}>
          <File/>在编辑器中打开
        </button>}
      </div>}
      <div key={selected?.path} className="diff-output inspector-scroll">
        {output ? lines?.slice(0, 3000).map((line, i) =>
          <div key={i} className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" :
            line.startsWith("@@") ? "chunk" : line.startsWith("diff --git") ? "diff-file" : ""}>{line || " "}</div>)
          : <div className="empty-note">{visible.length ? "没有可显示的文本差异" : "没有匹配的变更路径"}</div>}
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
  { id: "services", label: "本地服务", icon: Server },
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
      {panel === "files" && <IconButton label="新建目录" onClick={() => show({ type: "newDirectory", wt })}><FolderPlus/></IconButton>}
      {panel !== "events" && <IconButton label={"刷新" + label} onClick={() => {
        if (panel === "diff" && scope === "uncommitted") void flow().refreshDiff(wt.id);
        else setRefresh(n => n + 1);
      }}><RefreshCw/></IconButton>}
      <IconButton label="关闭右侧边栏" onClick={() => desk().configure({ rightOpen: false })}><X/></IconButton>
    </div>
    {panel === "files" && <Explorer wt={wt} refresh={refresh}/>}
    {panel === "search" && <ContentSearch wtId={wt.id} refresh={refresh}/>}
    {panel === "diff" && <>
      {wt.baseCommit !== "NONE" && <GitScopePicker scope={scope} select={next => {
        if (next === "uncommitted" && scope !== next) void flow().refreshDiff(wt.id);
        setScope(next);
      }}/>}
      {scope === "uncommitted" || wt.baseCommit === "NONE" ? <>
        <ReviewList wtId={wt.id}/>
        <WorkingChanges key={wt.id} wt={wt} viewBranch={() => setScope("branch")}/>
      </> : <GitHistory wt={wt} scope={scope} refresh={refresh}/>}
    </>}
    {panel === "events" && <Events/>}
    {panel === "services" && <LocalServices wtId={wt.id} refresh={refresh}/>}
  </aside>;
}
