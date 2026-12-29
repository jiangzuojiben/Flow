import { lazy, Suspense } from "react";
import { ClipboardCopy, GitBranch, GitMerge, Layers, ListChecks, MessageSquareText, TestTubeDiagonal, TriangleAlert } from "lucide-react";
import {
  dispatchActive, dispatchAttempt, dispatchChanges, dispatchModel, dispatchOwner, dispatchResults, dispatchStopNote, dispatchTaskLabels, unfinishedParents,
  testPhaseNames, type DispatchAttempt, type TaskDispatch,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { useTestFeed } from "../../workbench/delivery/testFeed";
import { copyText, openIntegration, show, showChange } from "../../workbench/actions";
import { openFromList } from "../../workbench/notifications";
import { IconButton } from "../../workbench/ui";

const Markdown = lazy(() => import("react-markdown"));

export function Evidence({ attempt, current = false }: { attempt: DispatchAttempt; current?: boolean }) {
  const snap = useFlowStore(s => s.snapshot);
  const { diff, branch, sessionId, worktreeId } = attempt;
  const session = snap.agentSessions.find(a => a.id === sessionId && a.worktreeId === worktreeId);
  const wt = snap.worktrees.find(w => w.id === worktreeId);
  const lastTest = useTestFeed(s => s.items.find(t => t.worktreeId === worktreeId && t.branch === branch));
  return <div className="dispatch-evidence">
    {attempt.error && <p className="dispatch-failure">{attempt.error}</p>}
    {attempt.output && <div className="dispatch-markdown">
      <Suspense fallback={<pre>{attempt.output}</pre>}>
        <Markdown components={{ img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span> }}>
          {attempt.output}
        </Markdown>
      </Suspense>
    </div>}
    {diff && <div className="dispatch-files">
      {diff.error ? <span>{diff.error}</span> : <>
        <b>{diff.total} 个文件</b><span>+{diff.additions} / −{diff.deletions}</span>
        {diff.files.slice(0, 12).map(path => <button key={path} disabled={!wt} onClick={() => wt && showChange(wt.id, path)}>{path}</button>)}
        {diff.total > Math.min(diff.files.length, 12) && <span>等 {diff.total} 个文件</span>}
      </>}
    </div>}
    <div className="dispatch-links">
      {branch && <button disabled={!wt} onClick={() => wt && showChange(wt.id, "")}>
        <GitBranch size={13}/>独立分支 {branch}{!wt && "（工作树已移除）"}</button>}
      {branch && wt && <button onClick={() => openIntegration(wt)}><GitMerge size={13}/>评审与合并</button>}
      {branch && wt && <button aria-label="测试与 PR" onClick={() => show({ type: "delivery", worktreeId: wt.id })}>
        <TestTubeDiagonal size={13}/>测试与 PR{lastTest && " · 最近" + testPhaseNames[lastTest.phase] + " " + lastTest.head.slice(0, 8)}
      </button>}
      {sessionId && (!current || !session) && <button disabled={!session} onClick={() => session &&
        openFromList({ kind: "session", id: session.id, worktreeId: session.worktreeId, failed: attempt.state === "failed" })}>
        <MessageSquareText size={13}/>{session ? "查看会话" : "会话已移除"}</button>}
    </div>
  </div>;
}

export function DispatchResults({ run }: { run: TaskDispatch }) {
  const { branches, files, overlaps, partial } = dispatchChanges(run);
  const target = useFlowStore(s => s.snapshot.worktrees.find(w => w.id === run.worktreeId));
  const batch = { title: run.title, branches: Object.fromEntries(run.tasks.flatMap(task => {
    const attempt = dispatchAttempt(task);
    return attempt?.branch ? [[attempt.branch, task.title]] : [];
  })) };
  return <div className="dispatch-report">
    {dispatchActive(run.state) && <p>当前为阶段性汇总，随任务进度更新。</p>}
    {branches > 0 && <section className="dispatch-integrate">
      <h3><Layers size={15}/>{branches} 个独立分支 · {partial ? "已记录 " : ""}{files} 个文件</h3>
      <p>写入基准 {run.baseCommit?.slice(0, 12)} · 分支未自动合并。{partial && "改动清单不完整，请在工作树中核对。"}</p>
      {target && <button className="secondary" onClick={() => show({ type: "integration", worktreeId: target.id, batch })}>
        <GitMerge size={14}/>评审本批分支</button>}
      {target && <button className="secondary" onClick={() => show({ type: "delivery", worktreeId: target.id, targetId: target.id, batch })}>
        <TestTubeDiagonal size={14}/>测试本批分支</button>}
      {overlaps.length > 0 && <div className="dispatch-overlap">
        <strong><TriangleAlert size={14}/>多个分支改动了同一路径，合并前请核对</strong>
        {overlaps.map(([path, ids]) => <p key={path}><code>{path}</code> · 任务 {ids.join("、")}</p>)}
      </div>}
    </section>}
    {dispatchResults(run).map(({ task, index, summary }) => {
      const attempt = dispatchAttempt(task);
      const parents = unfinishedParents(run, task);
      return <section key={task.id} className="dispatch-result" data-summary={summary}>
        <header>
          {summary ? <ListChecks size={17}/> : <span className="dispatch-index">{index}</span>}
          <h3>{task.title}</h3>
          <span className="spacer"/>
          <span data-state={task.state}>{dispatchTaskLabels[task.state]}</span>
          {attempt?.output && <IconButton label={"复制任务 " + index + " 的结果"} onClick={() => copyText(attempt.output!)}>
            <ClipboardCopy/></IconButton>}
        </header>
        <p>{[dispatchOwner(task), dispatchModel(attempt?.sessionId ? attempt : task),
          attempt && task.attempts.length > 1 && "第 " + task.attempts.length + " 次"].filter(Boolean).join(" · ")}</p>
        {parents.length > 0 && (task.state === "queued" || task.state === "blocked") &&
          <p>等待前置任务完成 · {parents.map(t => t.title).join("、")}</p>}
        {task.state === "succeeded" && !attempt?.output && <p>本次未返回文本，请查看会话与改动。</p>}
        {task.state === "canceled" && <p>{dispatchStopNote(task)}</p>}
        {attempt && <Evidence attempt={attempt}/>}
      </section>;
    })}
  </div>;
}
