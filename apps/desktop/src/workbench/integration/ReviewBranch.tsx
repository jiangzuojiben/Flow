import { useState } from "react";
import { ArrowRight, CheckCircle2, FastForward, FolderOpen, GitCommitHorizontal, GitMerge, MessagesSquare,
  SquareTerminal, TestTubeDiagonal, TriangleAlert, UsersRound } from "lucide-react";
import { currentTest, testActive, testPhaseNames, type MergePreview, type ReviewNote, type TreeStatus, type WorktreeRecord } from "@flow/shared";
import { useTestFeed } from "../delivery/testFeed";
import { flow, show } from "../actions";
import { useFlowStore } from "../../store/useFlowStore";
import { IconButton } from "../ui";
import { openDispatchDraft } from "../../components/teamwork/dispatchDesk";
import { branchDraft } from "./reviewRequests";
import { CommitReview, reviewed, ReviewFiles } from "./ReviewFiles";
import { BranchNotes } from "./ReviewPatch";
import { openTree, Pending, short, useRead, type RequestChange } from "./shared";

interface Props {
  target: WorktreeRecord;
  origin?: WorktreeRecord;
  source: string;
  status?: TreeStatus;
  request: RequestChange;
  commit: (wt: WorktreeRecord) => void;
  chooseTarget: (wt: WorktreeRecord) => void;
  refresh: () => void;
  next?: () => void;
  batch?: { title: string; branches: Record<string, string> };
}

type Tab = "incoming" | "result" | "local" | "commits" | "notes";

export function ReviewBranch(props: Props) {
  const { target, origin, source, status, chooseTarget, commit, refresh } = props;
  const sessions = useFlowStore(s => s.snapshot.agentSessions.filter(a => a.worktreeId === origin?.id).length);
  const test = useTestFeed(s => s.items.find(t => t.worktreeId === origin?.id));
  const info = useRead(source, () => flow().dispatchCommand({ type: "worktree.compare", worktreeId: target.id, source }));
  const dirty = !!status?.dirty;
  const local = useRead(dirty && origin ? origin.id : undefined,
    () => flow().dispatchCommand({ type: "worktree.localChanges", worktreeId: origin!.id }));
  const notes = useRead(origin?.id, () => flow().dispatchCommand({ type: "review.notes", worktreeId: origin!.id,
    operation: { action: "list" } }));
  const [edited, update] = useState<ReviewNote[]>();
  const [tab, select] = useState<Tab>(dirty && !status?.operation ? "local" : "incoming");
  const currentNotes = edited ?? notes.data?.notes ?? [];
  const owner = origin && notes.data ? { id: origin.id, notes: currentNotes, update } : undefined;
  const p = info.data;
  const session = origin && <div className="mi-row mi-open">
    <button className="secondary" onClick={() => show({ type: "delivery", worktreeId: origin.id, targetId: target.id,
      base: target.branch, batch: props.batch })}><TestTubeDiagonal size={14}/>测试与 PR</button>
    {p && !status?.operation && (p.ahead > 0 || dirty) && <button className="secondary"
      onClick={() => openDispatchDraft(origin, branchDraft(origin, target, p, dirty, flow().snapshot))}
      title="拟定两项只读评审和一项汇总，确认分派后才会运行"><UsersRound size={14}/>智能体评审</button>}
    {sessions > 0 && <IconButton label={"查看来源工作树的 " + sessions + " 个会话"}
      onClick={() => show({ type: "sessionCenter", worktreeId: origin.id })}><MessagesSquare/></IconButton>}
    <IconButton label="打开来源工作树" onClick={() => openTree(origin)}><FolderOpen/></IconButton>
    <IconButton label="在来源工作树新建终端" onClick={() => openTree(origin, true)}><SquareTerminal/></IconButton>
  </div>;
  if (!p) return <div className="mi-main">
    <div className="mi-row mi-title"><strong className="truncate">{source}</strong><div className="spacer"/>{session}</div>
    <Pending error={info.error} label="正在对照提交与文件，预检本地合并…"/>
    {info.error && <div className="mi-footer"><button className="secondary" onClick={refresh}>重新读取</button></div>}
  </div>;
  const included = p.relation === "included";
  const conflicts = p.conflicts.length;
  const clean = !p.blockers.length;
  const sameResult = !included && !conflicts && !p.warning && !p.result.length;
  const title = dirty && included ? "等待提交" : included ? "已合入" : conflicts ? "需要解决冲突" :
    p.warning ? "预检受阻" : sameResult ? "仅历史变化" : p.relation === "fast-forward" ? "可快进" : "可自动合并";
  const tabs: [Tab, string, number][] = [["incoming", "来源变更", p.incoming.length]];
  if (!included && !conflicts && !p.warning) tabs.push(["result", "合并结果", p.result.length]);
  if (dirty && origin) tabs.push(["local", "未提交", status.dirty]);
  if (p.ahead) tabs.push(["commits", "提交", p.ahead]);
  if (origin) tabs.push(["notes", "批注", currentNotes.length]);
  return <div className="mi-main">
    <div className="mi-head">
      <div className="mi-row mi-title">
        <div className="mi-direction" title={p.source + " → " + p.target}>
          <strong className="truncate">{p.source}</strong><ArrowRight size={15}/><strong className="truncate">{p.target}</strong>
        </div>
        <div className="spacer"/>{session}
        {!origin && <button className="secondary" onClick={() => props.request({
          title: "检出到独立工作树", accept: "检出分支",
          change: { action: "mount", source, revision: p.revision },
          message: "将本地分支 " + source + " (" + short(p.sourceHead) + ") 检出到新的工作目录。保留现有分支和提交，不影响目标工作树。已删除的会话不会恢复。",
        })}><FolderOpen size={14}/>检出到工作树</button>}
      </div>
      <div className="mi-row mi-meta">
        <span className={!clean || conflicts ? "mi-warn" : "mi-good"}>{!clean || conflicts ?
          <TriangleAlert size={13}/> : <CheckCircle2 size={13}/>}{title}</span>
        <span title={p.sourceHead}>来源 {short(p.sourceHead)}</span><span title={p.targetHead}>目标 {short(p.targetHead)}</span>
        <span>领先 {p.ahead} · 落后 {p.behind}</span>
        {!!test && status && <span className={test.phase === "passed" && currentTest(status, test) ? "mi-good" : "mi-warn"}>
          {test.whitespaceOnly ? "空白检查" : "测试"}{testActive(test.phase) || currentTest(status, test) ? testPhaseNames[test.phase] : "需重跑"}</span>}
        {!!p.overlaps.length && <span>{p.overlaps.length} 个共同修改</span>}
        {!!conflicts && <b className="mi-warn">{conflicts} 个冲突</b>}
      </div>
    </div>
    {!clean && <div className="mi-banner warn">
      <span>{p.blockers.join(" · ")}{dirty && !status?.operation && "。只合并已提交的内容。"}</span>
      {origin && (status?.operation ?
        <button className="mi-link" onClick={() => chooseTarget(origin)}>处理来源操作</button> :
        dirty && <button className="secondary" disabled={!!status?.busy} onClick={() => commit(origin)}>
          <GitCommitHorizontal size={13}/>提交来源改动</button>)}
    </div>}
    {sameResult && <div className="mi-banner mi-muted">
      合并不会改变目标文件。目标历史尚未包含全部来源提交，合入前将保留工作树。
    </div>}
    {conflicts > 0 && <details className="mi-warning-files">
      <summary>预检发现 {conflicts} 个冲突 · 开始合并后可逐个处理</summary>
      <p>{p.conflicts.join("、")}</p>
    </details>}
    <div className="mi-tabs" aria-label="评审范围">
      {tabs.map(([id, name, count]) => <button key={id} aria-pressed={tab === id} onClick={() => select(id)}>
        {id === "notes" && <MessagesSquare size={13}/>}{name}<span>{count}</span></button>)}
    </div>
    {tab === "notes" ? owner ? <BranchNotes owner={owner}/> : <Pending error={notes.error}/> :
      tab === "commits" ? <CommitReview preview={p} worktreeId={target.id}/> :
      tab === "local" ? local.data && !local.data.error ?
        <ReviewFiles worktreeId={target.id} key="local" range="local" local={local.data} preview={p}
          files={local.data.changedFiles} owner={owner}/> : <Pending error={local.error ?? local.data?.error}/> :
      tab === "incoming" && included ? <div className="mi-empty"><CheckCircle2 size={23} className="mi-good"/>
        {dirty ? "还没有新的来源提交。先评审未提交的文件，再提交需要合入的内容。" :
          "目标分支已经包含来源分支的所有提交。"}
        {dirty && <button className="mi-link" onClick={() => select("local")}>查看未提交的改动</button>}
      </div> : <ReviewFiles key={tab} range={tab} worktreeId={target.id} preview={p}
        files={p[tab]} owner={tab === "incoming" ? owner : undefined}/>}
    <MergeControls {...props} preview={p} noteCount={currentNotes.length} sessions={sessions}/>
  </div>;
}

function MergeControls({ preview: p, origin, status, noteCount, request, next, sessions, target, batch }:
  Props & { preview: MergePreview; noteCount: number; sessions: number }) {
  const [forceCommit, set] = useState(false);
  const fast = p.relation === "fast-forward" && !forceCommit;
  const { source, revision } = p;
  const canRetire = origin && !origin.isMainCheckout && origin.status !== "busy" && origin.id === p.sourceId &&
    status?.head === p.sourceHead && !status.error && !status.busy && !status.dirty && !status.operation &&
    !p.blockers.length && !p.retirementBlocker && !noteCount;
  const lastTest = useTestFeed(s => s.items.find(t => t.worktreeId === origin?.id));
  const verified = useTestFeed(s => s.items.find(t => t.worktreeId === target.id &&
    t.head === p.targetHead && t.branch === p.target && !t.dirty));
  const route = source + " (" + short(p.sourceHead) + ") → " + p.target + " (" + short(p.targetHead) + ")";
  const confirm = () => {
    const lines = [
      route, fast ? "将目标直接快进到来源提交，不创建额外提交。" :
        "在目标工作树启动合并并停在提交之前。可以核对暂存区、解决冲突，再决定是否创建合并提交。",
      p.incoming.length && "来源变更已阅 " + reviewed(revision + "incoming") + " / " + p.incoming.length + " 个文件。",
      p.conflicts.length && "预计发生 " + p.conflicts.length + " 个冲突。",
      !p.conflicts.length && !p.result.length && "预检显示此次操作只更新历史，目标文件内容不变。",
      noteCount && "来源工作树还有 " + noteCount + " 条评审批注，请确认已核对。",
      origin && (lastTest && status && currentTest(status, lastTest) && lastTest.head === p.sourceHead ?
        "来源测试" + testPhaseNames[lastTest.phase] + " · " + lastTest.passed + " / " + lastTest.total + " 步。" :
        "没有与本次来源提交一致的测试记录，可先打开「测试与 PR」。"),
      (origin ? "保留来源工作树与分支。" : "保留来源分支。") + "仅修改本地仓库，不推送。",
    ];
    request({ title: fast ? "确认快进目标分支" : "确认开始合并", change: { action: fast ? "advance" : "prepare", source, revision },
      message: lines.filter(Boolean).join("\n"), accept: fast ? "确认快进" : "开始合并" });
  };
  if (p.relation === "included") return <div className="mi-footer">
    <span className="mi-muted truncate" title={p.retirementBlocker}>{p.retirementBlocker ||
      (status?.dirty ? "来源仍有未提交文件" : origin ? "已保留来源工作树和分支" : "本地分支已保留")}</span>
    <div className="spacer"/>
    <button className="secondary" aria-label="验证合并结果" onClick={() => show({ type: "delivery",
      worktreeId: target.id, targetId: target.id, afterMerge: { source: p.source, head: p.targetHead }, batch })}>
      <TestTubeDiagonal size={14}/>{verified ? (verified.whitespaceOnly ? "目标空白检查" : "目标测试") + testPhaseNames[verified.phase] : "验证合并结果"}
    </button>
    {canRetire && <button className="secondary" onClick={() => request({
      title: "移除已合入的工作树", accept: "移除工作树", danger: true, change: { action: "retire", source, revision },
      message: route + "\n将删除本地工作目录及关联的 " + sessions + " 个会话、历史和工作区数据，无法撤销。保留本地分支 " +
        source + "。\n" + origin.path + "\n" + (p.remoteContainingSource ? "本地远程跟踪引用已包含来源提交 · " + p.remoteContainingSource :
          "未推送或无法确认推送状态，建议保留工作树。") + "\n如需保留会话，请取消并继续保留工作树。",
    })}>移除工作树并保留分支</button>}
    {next && <button className="primary" onClick={next}>下一分支<ArrowRight size={14}/></button>}
  </div>;
  return <div className="mi-footer">
    <span className="mi-muted truncate" title={p.base}>共同祖先 {short(p.base)}</span>
    <div className="spacer"/>
    {p.relation === "fast-forward" ? <select aria-label="合并方式" value={forceCommit ? "prepare" : "advance"}
      onChange={e => set(e.target.value === "prepare")}>
      <option value="advance">快进</option><option value="prepare">创建合并提交</option>
    </select> : <span className="mi-muted">提交前可复核</span>}
    <button className="primary" onClick={confirm} title={p.blockers.join(" · ")} disabled={!!p.blockers.length}>
      {fast ? <FastForward size={14}/> : <GitMerge size={15}/>}{fast ? "快进合并" : p.conflicts.length ? "合并并处理冲突" : "准备合并"}
    </button>
  </div>;
}
