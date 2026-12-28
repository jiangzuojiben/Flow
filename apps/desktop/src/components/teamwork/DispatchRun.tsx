import { useEffect, useState } from "react";
import {
  AlertCircle, ArrowUpRight, CheckCircle2, ChevronDown, CircleDashed, CirclePause, CircleSlash,
  ClipboardCopy, CopyPlus, FileText, GitBranch, Hand, Hourglass, LoaderCircle, Pause,
  Play, RotateCcw, Square, Timer, TriangleAlert,
} from "lucide-react";
import {
  dispatchActive, dispatchCounts, dispatchLabels, dispatchOwner, dispatchReport, dispatchTaskLabels, unfinishedParents,
  dispatchAttempt, dispatchStopNote, type DispatchControl, type DispatchTask, type DispatchTaskState, type TaskDispatch,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { copyText, flow, show, showChange } from "../../workbench/actions";
import { openFromList } from "../../workbench/notifications";
import { AgentIcon } from "../../workbench/ui";
import { addDispatchDraft, reportDraft } from "./dispatchDesk";
import { dispatchElapsed, duplicateDispatch } from "./dispatchPlan";
import { DispatchResults, Evidence } from "./DispatchEvidence";

const stateIcons = {
  queued: CircleDashed, running: LoaderCircle, succeeded: CheckCircle2, failed: AlertCircle, blocked: Hourglass,
  stopping: LoaderCircle, canceled: CircleSlash,
};

function StateTag({ state, label, approval }: { state: DispatchTaskState; label?: string; approval?: boolean }) {
  const Icon = approval ? Hand : stateIcons[state];
  return <span className="dispatch-tag" data-state={approval ? "attention" : state}>
    <Icon size={13} className={!approval && (state === "running" || state === "stopping") ? "animate-spin" : ""}/>
    {label ?? dispatchTaskLabels[state]}
  </span>;
}

function TaskRow({ run, task, index, now, disabled, control }: {
  run: TaskDispatch; task: DispatchTask; index: number; now: number; disabled: boolean;
  control: (command: DispatchControl) => void;
}) {
  const snap = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => !!s.socketSnapshot);
  const [expanded, setExpanded] = useState(false);
  const last = task.attempts.at(-1);
  const pending = task.state === "queued" || task.state === "blocked";
  const attempt = dispatchAttempt(task);
  const running = task.state === "running" || task.state === "stopping";
  const sid = attempt?.sessionId;
  const session = sid && snap.agentSessions.find(s => s.id === sid && s.worktreeId === attempt?.worktreeId);
  const reply = useFlowStore(s => sid && running ? s.messagesBySession[sid]?.find(m => m.id === attempt?.messageId) : undefined);
  useEffect(() => {
    if (running && sid && connected && !flow().messagesBySession[sid]?.some(m => m.id === attempt?.messageId))
      void flow().fetchSessionMessages(sid);
  }, [connected, running, sid, attempt?.messageId]);
  const approval = running && session && session.turn?.id === attempt?.messageId
    ? snap.agentApprovals?.find(a => a.sessionId === sid) : undefined;
  const tool = reply?.toolEvents.findLast(t => t.status === "running") ?? reply?.toolEvents.at(-1);
  const parents = unfinishedParents(run, task);
  const steps = task.dependsOn.map(id => "#" + (run.tasks.findIndex(t => t.id === id) + 1)).join(" · ");
  const canRetry = task.state === "failed" || task.state === "canceled";
  const live = task.state === "stopping" ? "正在等待当前进程退出…" : approval?.title ||
    (tool && tool.status === "running" ? tool.summary || tool.name : reply?.content.trim().slice(-150) || tool?.summary) ||
    (sid ? "等待智能体响应…" : task.policy === "worktree_write" ? "准备独立工作树…" : "正在创建会话…");
  const preview = pending
    ? parents.length ? "等待 " + parents.map(t => t.title).join("、") : run.state === "paused" ? "已暂停派发" : "等待空闲执行位"
    : running ? live : dispatchStopNote(task) || attempt?.error || attempt?.output || "没有文本输出";
  const previous = attempt ? task.attempts.slice(0, -1) : task.attempts;
  const retryOrStop = (action: "retry" | "stop") => control({
    runId: run.id, version: run.controlVersion, taskId: task.id, action, attemptId: last?.id,
  });
  return <article className="dispatch-task" data-state={approval ? "attention" : task.state}>
    <div className="dispatch-row">
      <button className="dispatch-expand" aria-expanded={expanded} aria-label={(expanded ? "收起" : "展开") + "任务 " + (index + 1)}
        onClick={() => setExpanded(!expanded)}>
        <span className="dispatch-index">{index + 1}</span>
        <span className="dispatch-row-name"><strong>{task.title}</strong>
          <span><AgentIcon id={task.providerId} size={12}/>{dispatchOwner(task)}
            {task.policy === "worktree_write" ? " · 独立写入" : " · 只读"}
            {steps && " · 依赖 " + steps}{task.attempts.length > 1 && " · 第 " + task.attempts.length + " 次"}</span>
        </span>
        <ChevronDown size={14}/>
      </button>
      <div className="dispatch-row-status">
        {attempt && <time>{dispatchElapsed(attempt.startedAt, attempt.endedAt, now)}</time>}
        <StateTag state={task.state} approval={!!approval} label={approval ? approval.questions ? "待回答" : "待审批" :
          task.state === "queued" && parents.length ? "等前置" : undefined}/>
      </div>
    </div>
    <div className="dispatch-row-detail">
      {!expanded && <p className="dispatch-progress-note">{preview}</p>}
      <div className="dispatch-links">
        {session && <button disabled={!connected} data-needs={!!approval} onClick={() => openFromList(approval
          ? { kind: approval.questions ? "question" : "approval", id: approval.id, sessionId: session.id, worktreeId: session.worktreeId }
          : { kind: "session", id: session.id, worktreeId: session.worktreeId, failed: task.state === "failed" })}>
          {approval ? "立即处理" : "打开会话"}<ArrowUpRight size={13}/></button>}
        {!expanded && attempt?.branch && snap.worktrees.some(w => w.id === attempt.worktreeId) &&
          <button onClick={() => showChange(attempt.worktreeId!, "")}><GitBranch size={12}/>
            {attempt.diff && !attempt.diff.error ? attempt.diff.total + " 个改动文件" : "查看工作树"}</button>}
        {canRetry && <button disabled={disabled} onClick={() => retryOrStop("retry")}><RotateCcw size={12}/>重试</button>}
        {["queued", "running"].includes(task.state) &&
          <button disabled={disabled} onClick={() => retryOrStop("stop")}><Square size={11}/>停止</button>}
      </div>
    </div>
    {expanded && <div className="dispatch-expanded">
      <p>{task.prompt}</p>
      {(attempt?.model || task.model) && <p>模型 · {attempt?.model ?? task.model}</p>}
      {(pending || running || task.state === "canceled") && <p>{preview}</p>}
      {attempt && <Evidence attempt={attempt} current/>}
      {previous.map((a, i) => <details key={a.id}><summary>第 {i + 1} 次 · {dispatchTaskLabels[a.state]} · {new Date(a.startedAt).toLocaleString()}</summary>
        <Evidence attempt={a}/></details>)}
    </div>}
  </article>;
}

export function DispatchRun({ runId, revision }: { runId: string; revision?: number }) {
  const snap = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => !!s.socketSnapshot);
  const [run, setRun] = useState<TaskDispatch>();
  const [now, setNow] = useState(Date.now);
  const [summary, setSummary] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const active = !!run && dispatchActive(run.state);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  useEffect(() => {
    if (!connected) return;
    const abort = new AbortController();
    void flow().dispatchCommand({ type: "team.tasks.get", runId }, abort.signal).then(({ run: next }) => {
      if (!abort.signal.aborted) {
        setRun(current => !current || current.revision <= next.revision ? next : current);
        setError("");
      }
    }, err => { if (!abort.signal.aborted) setError(err instanceof Error ? err.message : String(err)); });
    return () => abort.abort();
  }, [runId, revision, connected, refresh]);

  if (!run) return <div className="empty-note">{error || (connected ? "正在读取任务…" : "等待运行时重连…")}
    {error && <button className="secondary" onClick={() => setRefresh(v => v + 1)}>重新加载</button>}</div>;

  const change = async (command: DispatchControl) => {
    if (waiting) return;
    setWaiting(true);
    setError("");
    try {
      const { run: next } = await flow().dispatchCommand({ type: "team.tasks.control", command });
      setRun(current => !current || current.revision <= next.revision ? next : current);
      setSummary(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setWaiting(false); }
  };
  const control = (command: DispatchControl) => {
    const { action } = command;
    if (action === "pause" || action === "resume") return void change(command);
    const task = "taskId" in command && run.tasks.find(t => t.id === command.taskId);
    const stop = action === "cancel" || action === "stop";
    const target = task ? "「" + task.title + "」" : stop ? "整批任务" : "未完成的任务";
    show({ type: "confirm", title: (stop ? "停止" : "重试") + target + "？",
      message: stop ? "保留已有会话和改动。" + (task ? "依赖此项的任务将受阻，其他任务继续。" : "正在运行的任务和排队任务都会停止。") :
        "成功的任务不会重跑。重试会新建会话，写入任务从原基准新建独立工作树。前置任务成功后，受阻任务将重新排队。" +
        (run.state === "paused" ? "当前已暂停，继续派发后执行。" : "调用真实智能体可能消耗额度。"),
      accept: stop ? "确认停止" : "确认重试", neutral: !stop, run: () => change(command) });
  };
  const batch = (action: "pause" | "resume" | "cancel" | "retry-unfinished") =>
    control({ action, runId: run.id, version: run.controlVersion });
  const counts = dispatchCounts(run);
  const disabled = !connected || waiting || run.state === "stopping";
  const source = snap.worktrees.find(w => w.id === run.worktreeId);
  const fallback = source ?? snap.worktrees.find(w => w.projectId === run.projectId && w.isMainCheckout);
  const attention = run.tasks.filter(t => t.state === "running" &&
    snap.agentApprovals?.some(a => a.sessionId === t.attempts.at(-1)?.sessionId)).length;
  const report = dispatchReport(run);
  return <div className="dispatch-scroll">
    <div className="dispatch-body">
      <header className="dispatch-head">
        <div className="dispatch-run-name"><h2>{run.title}</h2>
          <p>{run.sourceName} · {new Date(run.createdAt).toLocaleString()} · 并发 {run.concurrency}</p></div>
        <div className="spacer"/>
        {active && <>
          <button className="secondary" disabled={disabled || (run.state !== "paused" && !counts.queued)}
            title="仅暂停新任务，已运行的任务继续执行" onClick={() => batch(run.state === "paused" ? "resume" : "pause")}>
            {run.state === "paused" ? <><Play size={13}/>继续派发</> : <><Pause size={13}/>暂停派发</>}</button>
          <button className="dispatch-subtle" disabled={disabled} onClick={() => batch("cancel")}><Square size={12}/>全部停止</button>
        </>}
        {!active && <>
          {!!(counts.failed + counts.canceled) && <button className="secondary" disabled={disabled || !source}
            onClick={() => batch("retry-unfinished")}><RotateCcw size={13}/>重试未完成</button>}
          {fallback && <button className="dispatch-subtle" onClick={() => addDispatchDraft(duplicateDispatch(run, fallback))}>
            <CopyPlus size={14}/>复用分派</button>}
        </>}
      </header>
      <div className="dispatch-meter">
        <div className="dispatch-meter-title">
          <strong data-state={run.state}>{dispatchLabels[run.state]}</strong>
          <b>{counts.succeeded} / {counts.total} 已完成</b>
          <div className="spacer"/><Timer size={13}/>{dispatchElapsed(run.createdAt, run.endedAt, now)}
        </div>
        <div className="dispatch-bar" role="progressbar" aria-label="成功完成的任务" aria-valuenow={counts.succeeded}
          aria-valuemin={0} aria-valuemax={counts.total}>
          {run.tasks.map(t => <span key={t.id} data-state={t.state} title={t.title + " · " + dispatchTaskLabels[t.state]}/>)}
        </div>
        <div className="dispatch-counts">
          {!!attention && <b><Hand size={13}/>{attention} 待处理</b>}
          <span>{counts.active} 执行中</span><span>{counts.queued} 排队</span>
          <span data-state={counts.failed ? "failed" : ""}>{counts.failed} 失败</span>
          <span data-state={counts.blocked ? "blocked" : ""}>{counts.blocked} 受阻</span>
          {!!counts.canceled && <span>{counts.canceled} 已停止</span>}
        </div>
        {run.state === "paused" && <p><CirclePause size={14}/>已暂停新任务，当前任务继续执行。恢复后自动补位。</p>}
        {run.interruptedAt && <p><TriangleAlert size={14}/>运行时已中断，未自动重新派发。重试前请核对原会话和改动。</p>}
      </div>
      <details className="dispatch-goal">
        <summary>共同目标 · {run.goal}</summary>
        <p>{run.goal}</p>{run.baseCommit && <p>写入基准 · {run.baseCommit} · 分支未自动合并</p>}
      </details>
      {(!connected || error) && <p role="alert" className="dispatch-failure">
        <TriangleAlert size={14}/>{!connected ? "与运行时断开，显示上次状态。" : error}
        {error && <button className="dispatch-subtle" onClick={() => setRefresh(v => v + 1)}>刷新</button>}
      </p>}
      <div className="dispatch-section">
        <button aria-pressed={!summary} onClick={() => setSummary(false)}>任务进度</button>
        <button aria-pressed={summary} onClick={() => setSummary(true)}>结果汇总</button>
        <div className="spacer"/>
        <button className="dispatch-subtle" onClick={() => copyText(report)}><ClipboardCopy size={14}/>复制汇总</button>
        <button className="dispatch-subtle" disabled={!source} onClick={() => reportDraft(run)}>
          <FileText size={14}/>转为聊天草稿</button>
      </div>
      {summary ? <DispatchResults run={run}/> : <div className="dispatch-list">{run.tasks.map((task, i) =>
        <TaskRow key={task.id} run={run} task={task} index={i} now={now} disabled={disabled} control={control}/>)}</div>}
    </div>
  </div>;
}
