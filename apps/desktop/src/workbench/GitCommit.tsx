import { memo, useEffect, useRef, useState } from "react";
import { GitBranch, GitCommitHorizontal, LoaderCircle, Minus, Plus, RefreshCw } from "lucide-react";
import type { GitIndexSnapshot, WorktreeRecord } from "@flow/shared";
import { assertSaved, flow, notice, openIntegration, show } from "./actions";
import { IconButton, Modal } from "./ui";
import { useNoticeEditor } from "./notifications";
import { draftKey, readCommitDraft, saveCommitDraft, useCommitDrafts } from "./commitDraft";

type Change = GitIndexSnapshot["files"][number];

// Avoid creating a DOM node per line on a very large diff, and avoid
// repainting the patch for every character of the commit message.
const StagedPatch = memo(function StagedPatch({ patch }: { patch: string }) {
  const [full, setFull] = useState(false);
  if (full) return <pre tabIndex={0} className="raw-index-diff">{patch}</pre>;
  const lines = patch.slice(0, 250000).split("\n", 3001);
  const more = patch.length > 250000 || lines.length > 3000;
  return <pre tabIndex={0}>{lines.slice(0, 3000).map((line, i) =>
    <div key={i} className={line.startsWith("+") ? "added" :
      line.startsWith("-") ? "removed" : line.startsWith("@@") ? "chunk" : ""}>{line || " "}</div>)}
    {more && <button className="secondary" onClick={() => setFull(true)}>预览已截断，查看完整文本差异</button>}
  </pre>;
});

type Props = { wt: WorktreeRecord; dismiss?: () => void };

export function GitCommit(props: Props) {
  return <CommitDialog key={draftKey(props.wt)} {...props}/>;
}

function CommitDialog({ wt, dismiss = () => show(null) }: Props) {
  const [snapshot, setSnapshot] = useState<GitIndexSnapshot>();
  const [error, setError] = useState("");
  const key = draftKey(wt);
  const message = useCommitDrafts(s => s[key] ?? readCommitDraft(key));
  const [busy, setBusy] = useState<"read" | "stage" | "commit" | null>("read");
  const sequence = useRef(0);
  const close = () => { if (!busy || busy === "read") dismiss(); };
  useNoticeEditor(busy === "stage" || busy === "commit" ? "暂存与提交" : undefined, true);
  const worktreeId = wt.id;
  const handleError = (error: unknown) => {
    flow().clearError();
    setError(error instanceof Error ? error.message : String(error));
  };
  const load = async () => {
    const id = ++sequence.current;
    setBusy("read");
    setError("");
    try {
      const state = await flow().dispatchCommand({ type: "worktree.index", worktreeId });
      if (id === sequence.current) setSnapshot(state);
    } catch (e) {
      if (id === sequence.current) { setSnapshot(undefined); handleError(e); }
    } finally {
      if (id === sequence.current) setBusy(null);
    }
  };
  useEffect(() => {
    void load();
    return () => { sequence.current++; };
  }, [worktreeId]);
  const change = async (file: Change) => {
    if (busy || !snapshot) return;
    const id = sequence.current;
    setBusy("stage");
    try {
      assertSaved([worktreeId]);
      await flow().dispatchCommand({
        type: "worktree.stage", worktreeId, revision: snapshot.revision, path: file.path, staged: !file.staged,
      });
      if (id === sequence.current) await load();
    } catch (e) {
      if (id !== sequence.current) return;
      handleError(e);
      setBusy(null);
    }
  };
  const staged = snapshot?.files.filter(f => f.staged) ?? [];
  const remaining = snapshot?.files.filter(f => f.unstaged) ?? [];
  const canCommit = snapshot && staged.length > 0 && !busy && !error && !!message.trim();
  const commit = async () => {
    if (!snapshot || !canCommit) return;
    const id = sequence.current;
    setBusy("commit");
    try {
      assertSaved([worktreeId]);
      const result = await flow().dispatchCommand({
        type: "worktree.commit", worktreeId, message, revision: snapshot.revision,
      });
      if (readCommitDraft(key) === message) saveCommitDraft(key, "");
      if (id === sequence.current) {
        dismiss();
        notice("已提交到 " + result.branch + " · " + result.commitSha.slice(0, 8));
      }
      if (flow().selectedWorktreeId === worktreeId) void flow().refreshDiff(worktreeId);
    } catch (e) {
      if (id !== sequence.current) return;
      handleError(e);
      setBusy(null);
    }
  };
  const row = (file: Change, stagedColumn: boolean) => {
    const both = file.staged && file.unstaged;
    const label = (stagedColumn ? "取消暂存 " : "暂存 ") + file.path;
    const status = stagedColumn ? file.status : file.unstagedStatus ?? file.status;
    return <div className="index-row" key={label}>
      <code className={status === "D" ? "minus" : "plus"}>{status}</code>
      <span title={file.path} className="truncate">{file.path}</span>
      {both && <small title="只提交已暂存的部分。如需调整，请使用终端。">部分暂存</small>}
      <IconButton label={label} disabled={!!busy || both || !!error} onClick={() => void change(file)}>
        {stagedColumn ? <Minus/> : <Plus/>}
      </IconButton>
    </div>;
  };
  return <Modal title="暂存与提交" width={1100} close={close}>
    <div className="form-body commit-body">
      <div className="modal-sub"><GitBranch size={14}/><strong>{snapshot?.branch ?? wt.branch}</strong>
        <span className="truncate" title={wt.path}>{wt.path}</span><div className="spacer"/>
        {busy && <LoaderCircle className="animate-spin" size={14}/>}
        <IconButton label="刷新暂存区" disabled={!!busy} onClick={() => void load()}><RefreshCw/></IconButton>
      </div>
      <div className="index-view">
        <div className="index-files">
          <h3>已暂存 · {staged.length}</h3>
          {staged.map(f => row(f, true))}
          {!staged.length && <small>点击文件旁的 ＋ 暂存</small>}
          <h3>未暂存 · {remaining.length}</h3>
          {remaining.map(f => row(f, false))}
          {!remaining.length && !busy && <small>没有未暂存的文件</small>}
        </div>
        <div className="index-diff">
          <h3>将要提交的变更 · HEAD → 暂存区</h3>
          {snapshot?.stagedDiff ? <StagedPatch key={snapshot.revision} patch={snapshot.stagedDiff}/> :
            <div className="empty-note">{busy ? "正在读取…" : "尚未暂存变更"}</div>}
        </div>
        <div className="index-diff">
          <h3>未暂存的变更 · 暂存区 → 工作区</h3>
          {snapshot?.unstagedDiff ? <StagedPatch key={snapshot.revision} patch={snapshot.unstagedDiff}/> :
            <div className="empty-note">{busy ? "正在读取…" : "没有未暂存的跟踪文件差异"}</div>}
          {remaining.some(f => f.unstagedStatus === "?") && <small>未跟踪文件仅列出路径，暂存后可预览。</small>}
        </div>
      </div>
      <label>提交说明<textarea rows={3} placeholder="简要说明这次改动" maxLength={4000} disabled={busy === "commit"}
        value={message} onChange={e => saveCommitDraft(key, e.target.value)}/></label>
      {error && <p className="error-text" role="alert">{error}
        {/冲突|合并|变基|拣选/.test(error) && <button className="secondary" onClick={() => openIntegration(wt, true)}>查看 Git 操作</button>}
      </p>}
      <footer>
        <span className="modal-sub">仅提交暂存区，会运行 Git 钩子。关闭后在当前窗口保留草稿。</span>
        <div className="spacer"/>
        <button className="secondary" disabled={!message || busy === "commit"} onClick={() => saveCommitDraft(key, "")}>丢弃草稿</button>
        <button className="secondary" onClick={close} disabled={!!busy && busy !== "read"}>关闭</button>
        <button className="primary" onClick={() => void commit()} disabled={!canCommit}>
          <GitCommitHorizontal size={15}/>{busy === "commit" ? "正在提交…" : "提交到本地 (" + staged.length + ")"}
        </button>
      </footer>
    </div>
  </Modal>;
}
