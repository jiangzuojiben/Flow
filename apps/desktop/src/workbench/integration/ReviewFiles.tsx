import { useState } from "react";
import { Check, CheckCircle2, ChevronRight, Circle, FileDiff, GitCommitHorizontal, TriangleAlert } from "lucide-react";
import type { ChangedFileEntry, GitComparison, MergePreview, WorktreeDiffSnapshot } from "@flow/shared";
import { flow } from "../actions";
import { sectionFor } from "../patchRows";
import { ReviewPatch, type NoteTarget, type PullNotes } from "./ReviewPatch";
import { Pending, short, useRead } from "./shared";

export type ReviewRange = "incoming" | "result" | "local" | "commit";
const readPaths = new Map<string, Set<string>>();

export function reviewed(key: string) {
  return readPaths.get(key)?.size ?? 0;
}

function remember(key: string, paths: Set<string>) {
  readPaths.delete(key);
  readPaths.set(key, paths);
  if (readPaths.size > 80) readPaths.delete(readPaths.keys().next().value!);
}

interface Props {
  worktreeId: string;
  preview: Pick<MergePreview, "revision" | "overlaps" | "conflicts" | "source">;
  range: ReviewRange;
  owner?: NoteTarget;
  local?: WorktreeDiffSnapshot;
  commit?: { headCommit: string; baseCommit: string | null };
  pull?: PullNotes & { scope: GitComparison; headCommit: string; baseCommit: string | null };
  files: (ChangedFileEntry & { binary?: boolean })[];
}

export function ReviewFiles({ worktreeId, preview: p, range, files, owner, local, commit, pull }: Props) {
  const key = (local?.capturedAt ?? commit?.headCommit ?? p.revision) + range;
  const [seen, setSeen] = useState(() => readPaths.get(key) ?? new Set<string>());
  const [filter, filterBy] = useState<"all" | "unread" | "shared">("all");
  const [chosen, select] = useState("");
  const overlaps = new Set(p.overlaps);
  const conflicts = new Set(p.conflicts);
  const visible = filter === "all" ? files : files.filter(f =>
    filter === "unread" ? !seen.has(f.path) : overlaps.has(f.path) || conflicts.has(f.path));
  const path = visible.find(f => f.path === chosen)?.path ?? visible[0]?.path;
  const diff = useRead(path, async () => {
    if (pull) return flow().dispatchCommand({ type: "worktree.historyPatch", worktreeId,
      scope: pull.scope, headCommit: pull.headCommit, baseCommit: pull.baseCommit, path });
    if (range === "local" && local)
      return { patch: sectionFor(local.unifiedDiff, path), truncated: !!local.truncated };
    if (range === "commit" && commit) return flow().dispatchCommand({ type: "worktree.historyPatch", worktreeId,
      scope: { kind: "commit", sha: commit.headCommit }, ...commit, path });
    return flow().dispatchCommand({ type: "worktree.mergePatch", worktreeId, source: p.source, revision: p.revision,
      range: range === "result" ? "result" : "incoming", path });
  });
  if (!files.length) return <div className="mi-empty"><CheckCircle2 size={19}/>
    {range === "result" ? "合并后目标文件内容不变。" : range === "local" ? "没有未提交的变更。" : "此范围没有文件差异。"}</div>;
  const next = (updated = seen) => {
    const index = visible.findIndex(f => f.path === path);
    const file = [...visible.slice(index + 1), ...visible.slice(0, index)].find(f => !updated.has(f.path));
    if (file) select(file.path);
  };
  const toggle = () => {
    const updated = new Set(seen);
    if (updated.has(path)) updated.delete(path);
    else { updated.add(path); next(updated); }
    setSeen(updated);
    remember(key, updated);
  };
  const totals = files.reduce((sum, f) => [sum[0] + f.additions, sum[1] + f.deletions], [0, 0]);
  return <div className="mi-review-files">
    <div className="mi-file-rail">
      <div className="mi-row mi-file-top">
        <select aria-label="筛选评审文件" value={filter} onChange={e => filterBy(e.target.value as typeof filter)}>
          <option value="all">全部 {files.length}</option>
          <option value="unread">未读 {files.length - seen.size}</option>
          {range === "incoming" && !!(overlaps.size || conflicts.size) && <option value="shared">共同修改或冲突</option>}
        </select>
        <div className="spacer"/>
        <span className="mi-numbers"><i>+{totals[0]}</i> <em>−{totals[1]}</em></span>
      </div>
      <div className="mi-file-scroll">
        {visible.map(f => {
          const conflict = range === "incoming" && conflicts.has(f.path);
          const overlap = range === "incoming" && overlaps.has(f.path);
          return <button className="mi-file" key={f.path} data-active={f.path === path} aria-pressed={f.path === path}
            aria-label={"评审文件 " + f.path} title={f.path} onClick={() => select(f.path)}>
            <span className="mi-file-name">{seen.has(f.path) ? <CheckCircle2 className="mi-good" size={14}/> : <FileDiff size={14}/>}
              <span className="truncate">{f.path.split("/").at(-1)}</span>
              {conflict && <TriangleAlert className="mi-warn" size={13}/>}</span>
            <span className="mi-file-meta">{f.binary ? "二进制" : <span className="mi-numbers">
              <i>+{f.additions}</i> <em>−{f.deletions}</em></span>}
              {conflict ? <b className="mi-warn">冲突</b> : overlap ? <b>共同修改</b> :
                <span>{({ M: "修改", A: "新增", D: "删除", R: "重命名", U: "冲突", "?": "未跟踪" })[f.status]}</span>}
              {f.path.includes("/") && <span className="truncate">{f.path.slice(0, f.path.lastIndexOf("/"))}</span>}
            </span>
          </button>;
        })}
        {!visible.length && <div className="mi-empty">没有匹配的文件</div>}
      </div>
      <div className="mi-progress"><span>已阅 {seen.size} / {files.length}</span>
        <progress max={files.length} value={seen.size} aria-label="评审进度"/></div>
    </div>
    <div className="mi-diff-area">
      {!path ? <div className="mi-empty"><Check size={20}/>已看完当前范围
        <button className="mi-link" onClick={() => filterBy("all")}>查看全部</button></div> :
        diff.data ? <ReviewPatch key={path} path={path} diff={diff.data} owner={owner} pull={pull}/> :
          <Pending error={diff.error} label="正在读取差异…"/>}
      {path && <div className="mi-review-actions">
        <span className="mi-muted truncate">{pull ? "＋ 批注变更行，或引用至总评" : owner ? "点行号旁的 ＋ 添加批注" : range === "result" ? "相对目标提交的净变化" : "只读预览"}</span>
        <div className="spacer"/>
        <button className="mi-link" onClick={() => next()} disabled={!visible.some(f => f.path !== path && !seen.has(f.path))}>
          下一未读<ChevronRight size={13}/></button>
        <button className="secondary" onClick={toggle} disabled={!diff.data}>
          {seen.has(path) ? <><Circle size={13}/>标为未读</> : <><Check size={14}/>标为已阅</>}
        </button>
      </div>}
    </div>
  </div>;
}

export function CommitReview({ preview, worktreeId }: { preview: MergePreview; worktreeId: string }) {
  const [sha, set] = useState<string>();
  const detail = useRead(sha, () => flow().dispatchCommand({ type: "worktree.historyDiff", worktreeId,
    scope: { kind: "commit", sha: sha! } }));
  if (sha) return <>
    <div className="mi-commit-head mi-row">
      <button className="mi-link" onClick={() => set(undefined)}>返回提交列表</button>
      <code>{short(sha)}</code><span className="truncate">{preview.commits.find(c => c.sha === sha)?.subject}</span>
    </div>
    {detail.data ? <ReviewFiles key={sha} worktreeId={worktreeId} preview={preview} range="commit" files={detail.data.changedFiles}
      commit={{ headCommit: sha, baseCommit: detail.data.baseCommit }}/> : <Pending error={detail.error}/>}
  </>;
  return <div className="mi-commits">
    {preview.commits.map(c => <button key={c.sha} onClick={() => set(c.sha)}>
      <GitCommitHorizontal size={15}/><code>{short(c.sha)}</code><b className="truncate" title={c.subject}>{c.subject}</b>
      <span>{c.author}</span><time>{c.date.slice(0, 10)}</time><ChevronRight size={14}/>
    </button>)}
    {preview.commits.length < preview.ahead && <p className="mi-muted">此处仅列出最近 {preview.commits.length} 条来源提交。</p>}
  </div>;
}
