import { useState } from "react";
import { Check, CheckCircle2, FileWarning, GitMerge, SquareTerminal, TriangleAlert, Undo2, UsersRound } from "lucide-react";
import { operationNames, type ConflictEntry, type MergeState, type TreeStatus, type WorktreeRecord } from "@flow/shared";
import { flow } from "../actions";
import { ConflictEditor } from "./ConflictEditor";
import { openDispatchDraft } from "../../components/teamwork/dispatchDesk";
import { conflictDraft } from "./reviewRequests";
import { ReviewPatch } from "./ReviewPatch";
import { openTree, Pending, short, useRead, type RequestChange } from "./shared";

interface Props {
  target: WorktreeRecord;
  status: TreeStatus;
  request: RequestChange;
  guard: (action: () => void) => void;
  setDirty: (value: boolean) => void;
}

export function MergeSession(props: Props) {
  const { target } = props;
  const result = useRead(target.id, () => flow().dispatchCommand({ type: "worktree.mergeState", worktreeId: target.id }));
  return result.data ? <Session {...props} state={result.data}
    request={req => props.request({ ...req, returnTo: result.data?.source })}/> : <Pending error={result.error}/>;
}

function Session({ target, state: s, status, request, guard, setDirty }: Props & { state: MergeState }) {
  const git = operationNames[s.operation];
  const source = s.source ?? short(s.incoming) ?? "传入分支";
  const suggestion = "合并 " + source + " 到 " + s.branch;
  const [message, set] = useState(suggestion);
  const [path, choose] = useState(s.conflicts[0]?.path ?? s.staged[0]);
  const conflict = s.conflicts.find(f => f.path === path);
  const ordinary = s.operation === "merge" && !!s.incoming && !status.error;
  const staged = !conflict && path !== undefined;
  const terminal = () => openTree(target, true);
  const select = (value: string) => {
    if (value === path) return;
    if (conflict) guard(() => choose(value));
    else choose(value);
  };
  const diff = useRead(staged ? path : undefined,
    () => flow().dispatchCommand({ type: "worktree.stagedPatch", worktreeId: target.id, path, revision: s.revision }));
  const blocked = status.busy || status.error;
  return <div className="mi-main mi-session">
    <div className="mi-head">
      <div className="mi-row mi-title">
        <GitMerge size={16}/>
        <strong className="truncate">{ordinary ? source + " → " + s.branch : git + "进行中"}</strong>
        <div className="spacer"/>
        {!!s.conflicts.length && ordinary && <button className="secondary" title="准备两项只读分析和一项汇总任务"
          onClick={() => guard(() => openDispatchDraft(target, conflictDraft(target, s, flow().snapshot)))}>
          <UsersRound size={14}/>分析冲突</button>}
        <button className="secondary" onClick={() => guard(terminal)}><SquareTerminal size={14}/>打开目标终端</button>
      </div>
      <div className="mi-row mi-meta">
        <span className={s.conflicts.length ? "mi-warn" : "mi-good"}>{s.conflicts.length ?
          <><TriangleAlert size={14}/>{s.conflicts.length} 个冲突</> : <><CheckCircle2 size={14}/>没有未解决冲突</>}</span>
        <span>已暂存 {s.staged.length}</span><span>待处理 {s.pending.length}</span>
        <span title={s.head}>当前 {short(s.head)}</span>
        {s.incoming && <span title={s.incoming}>传入 {short(s.incoming)}</span>}
      </div>
    </div>
    {(!s.managed || !s.canAbort || blocked || s.pending.length > 0 || s.commitReason) && <div className="mi-banner warn">
      {blocked || s.commitReason || s.abortReason || (!s.managed ? "检测到外部" + git + "，请在终端完成或中止，返回后刷新。" :
        s.pending.length ? "另有未暂存或未跟踪文件。请先核对并处理，再刷新。" :
        "合并状态或文件已变化，无法安全地自动中止。请核对暂存区，或在终端处理。")}
    </div>}
    <div className="mi-review-files">
      <div className="mi-file-rail mi-file-scroll">
        <h4>待解决 · {s.conflicts.length}</h4>
        {s.conflicts.map(f => <button className="mi-file" key={f.path} data-active={path === f.path} onClick={() => select(f.path)}
          aria-label={"冲突文件 " + f.path} aria-pressed={path === f.path} title={f.path}>
          <span className="mi-file-name"><FileWarning size={14} className="mi-warn"/><span className="truncate">{f.path}</span></span>
          <span className="mi-file-meta">{conflictKind(f)}</span>
        </button>)}
        <h4>已暂存 · {s.staged.length}</h4>
        {s.staged.map(name => <button className="mi-file" key={name} data-active={path === name} aria-pressed={path === name}
          aria-label={"已暂存文件 " + name} title={name} onClick={() => select(name)}>
          <span className="mi-file-name"><Check size={14} className="mi-good"/><span className="truncate">{name}</span></span>
        </button>)}
        {!!s.pending.length && <><h4>其他改动 · {s.pending.length}</h4>
          {s.pending.map(name => <div className="mi-file mi-muted truncate" title={name} key={name}>{name}</div>)}</>}
      </div>
      <div className="mi-diff-area">
        {conflict ? ordinary && conflict.editable && !blocked ?
          <Resolve key={path} file={conflict} state={s} worktreeId={target.id} source={source} request={request} setDirty={setDirty}/> :
          <div className="mi-empty">此文件或操作需要在终端中处理。处理完成后刷新。</div> :
          staged ? diff.data ? <ReviewPatch path={path} key={path} diff={diff.data}/> :
            <Pending error={diff.error} label="正在读取暂存区…"/> :
            <div className="mi-empty">{s.canCommit ? "目标文件内容不变。本次提交会保留两条分支的历史。" : "请在终端核对 Git 状态。"}</div>}
      </div>
    </div>
    {s.managed && <div className="mi-footer">
      <button className="secondary" disabled={!s.canAbort || !!blocked}
        onClick={() => request({ title: "中止本次合并", accept: "确认中止", danger: true,
          change: { action: "abort", revision: s.revision },
          message: "目标 " + s.branch + " 将恢复到合并前的 " + short(s.head) +
            "，本次合并中做出的冲突选择和暂存结果会被丢弃。来源工作树不受影响。" })}>
        <Undo2 size={14}/>中止合并</button>
      {s.canCommit ? <input aria-label="合并说明" maxLength={4000} value={message} onChange={e => {
        set(e.target.value); setDirty(e.target.value !== suggestion);
      }}/> : <><div className="spacer"/><span className="mi-muted truncate">解决冲突并核对暂存区后即可完成</span></>}
      <button className="primary" disabled={!s.canCommit || !message.trim() || !!blocked}
        onClick={() => request({ title: "确认合并提交", accept: "创建合并提交",
          change: { action: "finish", revision: s.revision, message },
          message: "在 " + s.branch + " 上创建合并提交，包含当前暂存区的 " + s.staged.length + " 个文件。将运行 Git 钩子。\n" +
            short(s.head) + " + " + short(s.incoming) + "\n" + message.trim() })}>
        <GitMerge size={14}/>完成合并</button>
    </div>}
  </div>;
}

function conflictKind(file: ConflictEntry) {
  if (!file.editable) return "在终端中处理";
  if (!file.ours || !file.theirs) return "修改与删除";
  return file.base ? "双方修改" : "双方新增";
}

function Resolve({ file, state, worktreeId, source, request, setDirty }: Pick<Props, "request" | "setDirty"> & {
  file: ConflictEntry; state: MergeState; worktreeId: string; source: string;
}) {
  const result = useRead(file.path, () => flow().dispatchCommand({ type: "worktree.conflictFile",
    worktreeId, revision: state.revision, path: file.path }));
  return result.data ? <ConflictEditor file={result.data} revision={state.revision}
    ours={state.branch} theirs={source} request={request} setDirty={setDirty}/> :
    <Pending error={result.error} label="正在载入冲突版本…"/>;
}
