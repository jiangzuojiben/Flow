import { useEffect, useState } from "react";
import { Copy, Maximize2 } from "lucide-react";
import type { FlowCommand, FlowCommandResultMap, GitComparison, GitHistoryDiff } from "@flow/shared";
import { copyText, flow } from "./actions";
import { IconButton, Modal } from "./ui";

type Read = Extract<FlowCommand, { type: "worktree.historyDiff" | "worktree.historyPatch" }>;

// Responses belong to one exact range and file. Never install them in the
// live workspace diff used by reviews, tools, and the status bar.
function useHistoryRead<C extends Read>(command: C) {
  const key = JSON.stringify(command);
  const [state, setState] = useState<{ key: string; data?: FlowCommandResultMap[C["type"]]; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    flow().dispatchCommand(command).then(data => {
      if (active) setState({ key, data });
    }).catch(e => {
      if (active) setState({ key, error: e instanceof Error ? e.message : "读取差异失败。" });
    });
    return () => { active = false; };
  }, [key, attempt]);
  const retry = () => { setState(undefined); setAttempt(n => n + 1); };
  const current = state?.key === key ? state : undefined;
  return {
    data: current?.data,
    pending: <div className="empty-note" role="status">{current?.error || "正在读取差异…"}
      {current?.error && <button className="history-more" onClick={retry}>重试</button>}
    </div>,
  };
}

function PatchText({ patch, truncated, expanded }: FlowCommandResultMap["worktree.historyPatch"] & { expanded?: boolean }) {
  const [limit, setLimit] = useState(1500);
  // In the sidebar the path and range are already visible. Keep metadata
  // for mode-only changes and show every header in the larger view.
  const hunk = expanded ? -1 : patch.indexOf("\n@@ ");
  const lines = patch.slice(hunk + 1).split("\n", limit + 1);
  return <div className="diff-output inspector-scroll history-patch" role="region" aria-label="文件差异" tabIndex={0}>
    {lines.slice(0, limit).map((line, i) => <div key={i}
      className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" :
        line.startsWith("@@") ? "chunk" : line.startsWith("diff --git") ? "diff-file" : ""}>{line || " "}</div>)}
    {lines.length > limit ? <button className="history-more" onClick={() => setLimit(n => n + 1500)}>显示更多行</button> :
      truncated && <p className="menu-note">预览已截断，请在终端查看完整差异。</p>}
  </div>;
}

function FilePatch({ worktreeId, scope, diff, path }: {
  worktreeId: string; scope: GitComparison; diff: GitHistoryDiff; path: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const { data, pending } = useHistoryRead({
    type: "worktree.historyPatch", worktreeId, scope, baseCommit: diff.baseCommit, headCommit: diff.headCommit, path,
  });
  if (!data) return pending;
  if (!data.patch) return <p className="empty-note">没有可显示的文本差异</p>;
  return <>
    <div className="history-caption"><span className="truncate" title={path}>{path}</span>
      <IconButton label="放大文件差异" onClick={() => setExpanded(true)}><Maximize2/></IconButton>
    </div>
    <PatchText {...data}/>
    {expanded && <Modal width={980} title="只读文件差异" close={() => setExpanded(false)}>
      <div className="history-expanded"><PatchText {...data} expanded/></div>
    </Modal>}
  </>;
}

export function HistoryFiles({ worktreeId, scope }: { worktreeId: string; scope: GitComparison }) {
  const [path, setPath] = useState("");
  const [limit, setLimit] = useState(200);
  const { data: diff, pending } = useHistoryRead({ type: "worktree.historyDiff", worktreeId, scope });
  if (!diff) return pending;
  const { commit, baseCommit, headCommit, changedFiles } = diff;
  const file = changedFiles.find(f => f.path === path) ?? changedFiles[0];
  const label = !commit ? "共同祖先" : commit.parents.length > 1 ? "第一父提交" : baseCommit ? "父提交" : "空树";
  return <>
    {commit && <div className="history-subject truncate" title={commit.subject}>{commit.subject || "（无提交说明）"}</div>}
    <div className="history-caption">
      <span className="truncate" title={[baseCommit || "空树", headCommit].join(" → ")}>
        {label} {baseCommit?.slice(0, 8)} → {headCommit.slice(0, 8)}
      </span>
      <IconButton label="复制提交哈希" onClick={() => copyText(headCommit)}><Copy/></IconButton>
    </div>
    {file ? <>
      <div className="change-list history-files" role="group" aria-label="历史变更文件">
        <div className="menu-note">变更文件 · {changedFiles.length}</div>
        {changedFiles.slice(0, limit).map(f => <button key={f.path} title={f.path} className="file-row" aria-pressed={f.path === file.path}
          onClick={() => setPath(f.path)}>
          <code className={f.status === "D" ? "minus" : "plus"}>{f.status}</code>
          <span className="truncate">{f.path}</span>
          {f.binary ? <small>二进制</small> : <>
            <small className="plus">+{f.additions}</small><small className="minus">−{f.deletions}</small>
          </>}
        </button>)}
        {changedFiles.length > limit && <button className="history-more" onClick={() => setLimit(n => n + 200)}>显示更多文件</button>}
      </div>
      {file.binary ? <div className="empty-note">二进制文件，无法显示文本差异。</div> :
        <FilePatch key={file.path} worktreeId={worktreeId} scope={scope} diff={diff} path={file.path}/>}
    </> : <div className="empty-note">{commit ? "此提交没有文件变更" : "当前分支相对共同祖先没有已提交的变更"}</div>}
  </>;
}
