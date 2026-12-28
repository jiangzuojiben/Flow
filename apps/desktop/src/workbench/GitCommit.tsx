import { memo, useEffect, useRef, useState } from "react";
import { GitBranch, GitCommitHorizontal, LoaderCircle, Minus, Plus, RefreshCw } from "lucide-react";
import type { GitIndexSnapshot, WorktreeRecord } from "@flow/shared";
import { assertSaved, flow, notice, openIntegration, show } from "./actions";
import { IconButton, Modal } from "./ui";
import { useNoticeEditor } from "./notifications";

type Change = GitIndexSnapshot["files"][number];

// Avoid creating a DOM node per line on a very large diff, and avoid
// repainting the patch for every character of the commit message.
const StagedPatch = memo(function StagedPatch({ patch }: { patch: string }) {
  const [full, setFull] = useState(false);
  if (full) return <pre className="raw-index-diff">{patch}</pre>;
  const lines = patch.slice(0, 250000).split("\n", 3001);
  const more = patch.length > 250000 || lines.length > 3000;
  return <pre>{lines.slice(0, 3000).map((line, i) =>
    <div key={i} className={line.startsWith("+") ? "added" :
      line.startsWith("-") ? "removed" : line.startsWith("@@") ? "chunk" : ""}>{line || " "}</div>)}
    {more && <button className="secondary" onClick={() => setFull(true)}>预览已截断，查看完整文本差异</button>}
  </pre>;
});

export function GitCommit({ wt, dismiss = () => show(null) }: { wt: WorktreeRecord; dismiss?: () => void }) {
  const [snapshot, setSnapshot] = useState<GitIndexSnapshot>();
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<"read" | "stage" | "commit" | null>("read");
  const sequence = useRef(0);
  const close = () => { if (!busy || busy === "read") dismiss(); };
  useNoticeEditor(message ? "暂存与提交" : undefined, busy === "stage" || busy === "commit");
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
    setBusy("stage");
    try {
      assertSaved([worktreeId]);
      await flow().dispatchCommand({
        type: "worktree.stage", worktreeId, revision: snapshot.revision, path: file.path, staged: !file.staged,
      });
      await load();
    } catch (e) {
      handleError(e);
      setBusy(null);
    }
  };
  const staged = snapshot?.files.filter(f => f.staged) ?? [];
  const remaining = snapshot?.files.filter(f => !f.staged) ?? [];
  const canCommit = snapshot && staged.length > 0 && !busy && !error && !!message.trim();
  const commit = async () => {
    if (!snapshot || !canCommit) return;
    setBusy("commit");
    try {
      assertSaved([worktreeId]);
      const result = await flow().dispatchCommand({
        type: "worktree.commit", worktreeId, message, revision: snapshot.revision,
      });
      dismiss();
      notice("已提交到 " + result.branch + " · " + result.commitSha.slice(0, 8));
      if (flow().selectedWorktreeId === worktreeId) void flow().refreshDiff(worktreeId);
    } catch (e) {
      handleError(e);
      setBusy(null);
    }
  };
  const row = (file: Change) => {
    const both = file.staged && file.unstaged;
    const label = (file.staged ? "取消暂存 " : "暂存 ") + file.path;
    return <div className="index-row" key={file.path}>
      <code className={file.status === "D" ? "minus" : "plus"}>{file.status}</code>
      <span title={file.path} className="truncate">{file.path}</span>
      {both && <small title="只提交已暂存的部分。如需调整，请使用终端。">部分暂存</small>}
      <IconButton label={label} disabled={!!busy || both || !!error} onClick={() => void change(file)}>
        {file.staged ? <Minus/> : <Plus/>}
      </IconButton>
    </div>;
  };
  return <Modal title="暂存与提交" width={860} close={close}>
    <div className="form-body commit-body">
      <div className="modal-sub"><GitBranch size={14}/><strong>{snapshot?.branch ?? wt.branch}</strong>
        <span className="truncate" title={wt.path}>{wt.path}</span><div className="spacer"/>
        {busy && <LoaderCircle className="animate-spin" size={14}/>}
        <IconButton label="刷新暂存区" disabled={!!busy} onClick={() => void load()}><RefreshCw/></IconButton>
      </div>
      <div className="index-view">
        <div className="index-files">
          <h3>已暂存 · {staged.length}</h3>
          {staged.map(row)}
          {!staged.length && <small>点击文件旁的 ＋ 暂存</small>}
          <h3>未暂存 · {remaining.length}</h3>
          {remaining.map(row)}
          {!remaining.length && !busy && <small>没有未暂存的文件</small>}
        </div>
        <div className="index-diff">
          <h3>将要提交的变更</h3>
          {snapshot?.stagedDiff ? <StagedPatch key={snapshot.revision} patch={snapshot.stagedDiff}/> :
            <div className="empty-note">{busy ? "正在读取…" : "尚未暂存变更"}</div>}
        </div>
      </div>
      <label>提交说明<textarea rows={3} placeholder="简要说明这次改动" maxLength={4000} disabled={busy === "commit"}
        value={message} onChange={e => setMessage(e.target.value)}/></label>
      {error && <p className="error-text" role="alert">{error}
        {/冲突|合并|变基|拣选/.test(error) && <button className="secondary" onClick={() => openIntegration(wt, true)}>查看 Git 操作</button>}
      </p>}
      <footer>
        <span className="modal-sub">仅提交暂存区，会运行仓库的 Git 钩子。关闭窗口会保留暂存状态。</span>
        <div className="spacer"/>
        <button className="secondary" onClick={close} disabled={!!busy && busy !== "read"}>关闭</button>
        <button className="primary" onClick={() => void commit()} disabled={!canCommit}>
          <GitCommitHorizontal size={15}/>{busy === "commit" ? "正在提交…" : "提交到本地 (" + staged.length + ")"}
        </button>
      </footer>
    </div>
  </Modal>;
}
