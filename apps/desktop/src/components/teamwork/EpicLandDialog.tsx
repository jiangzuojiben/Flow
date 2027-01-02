import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, Archive, CheckCircle2, Copy, ExternalLink, GitBranch, GitMerge, GitPullRequest,
  LoaderCircle, MessageSquare, RefreshCw, RotateCcw, ShieldAlert, Sparkles, Upload,
} from "lucide-react";
import { buildEpicPrDraft, chooseAgent, isManagedEpicBranch } from "@flow/shared";
import type {
  EpicAutoRunRecord, EpicDeliveryState, EpicGitStatusSnapshot, EpicLandPolicy, EpicPullRequestRecord, GitUploadMode,
  MergeTrainEntry, MergeTrainPhase, ProjectGitDeliveryPolicy, TeamTicketRecord, TicketEpicRecord,
  WorktreeDiffSnapshot, WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { copyText, flow, notice, openChat, report } from "../../workbench/actions";
import { agentPreferences } from "../../workbench/desk";
import { Modal } from "../../workbench/ui";
import { TicketGitDeliveryBadge, TicketGitDeliveryCard } from "./TicketGitUploadDialog";

type DeliveryProps = {
  epic: TicketEpicRecord;
  siblings: TeamTicketRecord[];
  autoRun?: EpicAutoRunRecord;
  syncing: boolean;
  onDeliveryChange?: (delivery: EpicDeliveryState) => void;
};

type Summary = Pick<WorktreeDiffSnapshot, "baseCommit" | "headCommit" | "changedFiles" | "truncated"> & {
  dirtyDiff?: string;
};

const labels = {
  unavailable: "无可用工作树",
  no_changes: "无待合入变更",
  ready: "待合入",
  base_dirty: "主干有未提交改动",
  conflict: "存在冲突",
  blocked: "合入受阻",
  landed: "已合入",
};

const TRAIN_PHASE_SHORT: Record<MergeTrainPhase, string> = {
  queued: "排队等待合入",
  preflight: "列车预检中",
  rebasing: "列车变基中",
  ai_resolving: "AI 解冲突中",
  verifying: "门禁校验中",
  landing: "合入写入中",
  cleanup: "清理工作树中",
};

const TRAIN_PHASE_DETAIL: Record<MergeTrainPhase, string> = {
  queued: "排队等待项目串行合入列车",
  preflight: "合入列车执行中 · 无头交付预检",
  rebasing: "合入列车执行中 · 变基对齐最新基准分支",
  ai_resolving: "合入列车执行中 · AI 受控变基解冲突（仅限 1 轮）",
  verifying: "合入列车执行中 · 编译与门禁验收校验",
  landing: "合入列车执行中 · 写入目标基准分支",
  cleanup: "合入列车执行中 · 清理隔离工作树",
};

const TRAIN_STEPS: Array<{ phase: MergeTrainPhase; label: string }> = [
  { phase: "queued", label: "排队" },
  { phase: "preflight", label: "预检" },
  { phase: "rebasing", label: "变基" },
  { phase: "ai_resolving", label: "AI 解冲突" },
  { phase: "verifying", label: "校验" },
  { phase: "landing", label: "合入" },
  { phase: "cleanup", label: "清理" },
];

function isEquivalentLanded(state?: EpicDeliveryState): boolean {
  return state?.status === "landed" &&
    (state.landedSource === "squash_equivalent" || state.landedSource === "patch_equivalent");
}

function isRemotePrConfirmedLanded(state?: EpicDeliveryState): boolean {
  return state?.status === "landed" && state.landedSource === "remote_pr_confirmed";
}

function hasLiveIsolatedWorktree(state: EpicDeliveryState | undefined, worktrees: WorktreeRecord[]): boolean {
  if (!state?.worktreeId || state.cleanedUp) return false;
  if (!worktrees.length) return true;
  return worktrees.some(w => w.id === state.worktreeId && !w.isMainCheckout && w.status !== "archived");
}

function canArchiveLandedWorktree(
  state: EpicDeliveryState | undefined,
  worktrees: WorktreeRecord[],
  train?: MergeTrainEntry | null,
): boolean {
  return Boolean(
    !train &&
    state?.status === "landed" &&
    !state.cleanedUp &&
    !state.hasUncommittedChanges &&
    isManagedEpicBranch(state.branch) &&
    hasLiveIsolatedWorktree(state, worktrees),
  );
}

function canForceArchiveRemoteMergedWorktree(
  state: EpicDeliveryState | undefined,
  worktrees: WorktreeRecord[],
  train?: MergeTrainEntry | null,
): boolean {
  return Boolean(
    !train &&
    state &&
    state.status !== "landed" &&
    state.status !== "unavailable" &&
    !state.cleanedUp &&
    !state.hasUncommittedChanges &&
    isManagedEpicBranch(state.branch) &&
    hasLiveIsolatedWorktree(state, worktrees),
  );
}

function trainChipLabel(entry: MergeTrainEntry, queueLength: number): string {
  const posTag = queueLength > 1 ? ` ${entry.position}/${queueLength}` : "";
  if (entry.phase === "queued") {
    return queueLength > 1 ? `合入排队 ${entry.position}/${queueLength}` : `合入排队 #${entry.position}`;
  }
  if (entry.phase === "ai_resolving") {
    return `AI 变基解冲突中${posTag}`;
  }
  return `${TRAIN_PHASE_SHORT[entry.phase]}${posTag}`;
}

function activePullRequest(pr?: EpicPullRequestRecord): EpicPullRequestRecord | undefined {
  return pr && pr.state !== "CLOSED" ? pr : undefined;
}

function prStatusLabel(pr: EpicPullRequestRecord): string {
  if (pr.state === "MERGED") return `PR #${pr.number} · 已合并`;
  if (pr.draft) return `PR #${pr.number} · 草稿 PR`;
  return `PR #${pr.number} · 查看 PR`;
}

function statusText(
  state: EpicDeliveryState,
  pr: boolean,
  hasLocalWt: boolean,
  train?: MergeTrainEntry | null,
  queueLength = 0,
) {
  if (train) return trainChipLabel(train, queueLength);
  const activePr = activePullRequest(state.pullRequest);
  if (state.status === "landed") {
    if (isRemotePrConfirmedLanded(state)) {
      return state.cleanedUp || !hasLocalWt ? "远端 PR 已合入 · 已归档" : "远端 PR 已合入 · 待归档";
    }
    if (isEquivalentLanded(state)) {
      return state.cleanedUp || !hasLocalWt ? "Squash 已合入 · 已归档" : "Squash 已合入 · 待归档";
    }
    return `已合入 ${state.landedCommit?.slice(0, 8) ?? ""}${state.cleanupError ? " · 清理未完成" : ""}`;
  }
  if (activePr) return prStatusLabel(activePr);
  if (state.status === "ready" && pr) return "待创建 PR";
  return labels[state.status];
}

function notifyLanded(state: EpicDeliveryState, summary?: Summary) {
  const rebuild = !summary || summary.changedFiles.some(f => !/\.(md|txt|rst)$/i.test(f.path));
  notice([
    `${state.epicId} 已合入 ${state.baseBranch ?? "主分支"}`,
    state.landedCommit?.slice(0, 8),
    state.cleanupError || (state.cleanedUp && "工作树已清理"),
    rebuild && "运行中的应用如需加载新代码，请重新构建并重启",
  ].filter(Boolean).join(" · "));
}

// Read the epic checkout without replacing the user's selected worktree or Inspector diff.
async function readSummary(state: EpicDeliveryState, signal?: AbortSignal): Promise<Summary> {
  if (!state.worktreeId) throw new Error("找不到母单关联的工作树。");
  const res = await fetch(`${flow().serverUrl}/api/worktrees/${encodeURIComponent(state.worktreeId)}/diff`, { signal });
  const { ok, diff, error }: { ok: boolean; diff?: WorktreeDiffSnapshot; error?: string } = await res.json();
  if (!ok || !diff || diff.error) throw new Error(diff?.error || error || "无法读取改动摘要");
  if (diff.worktreeId !== state.worktreeId || diff.branch !== state.branch || diff.headCommit === "MISSING" ||
      (state.headCommit && state.headCommit !== diff.headCommit)) {
    throw new Error("工作树或提交已变化，请重新预检。");
  }
  const { baseCommit, headCommit, changedFiles, truncated } = diff;
  return { baseCommit, headCommit, changedFiles, truncated, dirtyDiff: state.hasUncommittedChanges ? diff.unifiedDiff : undefined };
}

// Only the PR preference is renderer-local. Auto-land always comes from the runtime.
function loadPrOnly(key: string) {
  try { return localStorage.getItem(key) === "1"; }
  catch { return false; }
}

export function EpicDeliveryControls({ epic, siblings, autoRun, syncing, onDeliveryChange }: DeliveryProps) {
  const { projectId, id: epicId } = epic;
  const prefKey = `flow.epicPrOnly:${projectId}:${epicId}:${epic.createdAt}`;
  const [prOnly, setPrOnly] = useState(() => loadPrOnly(prefKey));
  const [delivery, setDelivery] = useState(autoRun?.delivery);
  const [summary, setSummary] = useState<Summary>();
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(true);
  const [saving, setSaving] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const onDeliveryChangeRef = useRef(onDeliveryChange);
  onDeliveryChangeRef.current = onDeliveryChange;
  const allDone = siblings.every(t => t.status === "done");
  const running = autoRun?.status === "running";
  const worktrees = useFlowStore(s => s.snapshot.worktrees);
  const mergeTrains = useFlowStore(s => s.snapshot.mergeTrains);
  const project = useFlowStore(s => s.snapshot.projects.find(p => p.id === projectId));
  const defaultBranch = project?.defaultBranch;
  const uploadMode: GitUploadMode = project?.gitDeliveryPolicy?.uploadMode ?? "branch_pr";
  const projectTrain = (mergeTrains ?? [])
    .filter(e => e.projectId === projectId)
    .sort((a, b) => a.position - b.position);
  const liveTrain = projectTrain.find(e => e.epicId === epicId) ?? autoRun?.train ?? null;
  const activePr = activePullRequest(delivery?.pullRequest);
  const showStatus = siblings.every(t => t.status === "done" || t.status === "in_review") ||
    !!autoRun?.delivery || autoRun?.status === "completed" ||
    delivery?.status === "landed" || !!delivery?.gitDelivery || Boolean(activePr) || Boolean(liveTrain);
  const worktreesKey = siblings.map(t => t.worktreeId).join(",");
  const relatedWtIds = new Set([autoRun?.worktreeId, autoRun?.delivery?.worktreeId, ...siblings.map(t => t.worktreeId)].filter(Boolean));
  const liveWorktreesKey = worktrees
    .filter(w => w.projectId === projectId && !w.isMainCheckout && w.status !== "archived" && relatedWtIds.has(w.id))
    .map(w => `${w.id}:${w.branch}:${w.status}`)
    .join(",");
  const nonDefaultBase = defaultBranch && delivery?.baseBranch && delivery.baseBranch !== defaultBranch;
  const landed = autoRun?.delivery?.landedCommit;
  const previousLand = useRef(landed);
  const wasInTrain = useRef(Boolean(liveTrain));
  const inspectSeqRef = useRef(0);
  const activeDialogLandRef = useRef(false);
  const suppressTrainInspectRef = useRef(false);
  const lastDialogLandEndAtRef = useRef(0);

  useEffect(() => {
    if (landed && previousLand.current !== landed && autoRun?.delivery?.status === "landed") {
      setDelivery(autoRun.delivery);
      onDeliveryChangeRef.current?.(autoRun.delivery);
      if (!isEquivalentLanded(autoRun.delivery) && !isRemotePrConfirmedLanded(autoRun.delivery)) {
        notifyLanded(autoRun.delivery);
      }
    }
    previousLand.current = landed;
  }, [landed, autoRun?.delivery]);

  useEffect(() => {
    if (wasInTrain.current && !liveTrain) {
      const recentDialogLand =
        activeDialogLandRef.current ||
        suppressTrainInspectRef.current ||
        Date.now() - lastDialogLandEndAtRef.current < 1500;
      if (recentDialogLand) {
        if (!activeDialogLandRef.current) {
          suppressTrainInspectRef.current = false;
        }
      } else {
        setRevision(n => n + 1);
      }
    }
    wasInTrain.current = Boolean(liveTrain);
  }, [liveTrain]);

  useEffect(() => {
    if (syncing) return;
    const controller = new AbortController();
    const { signal } = controller;
    const seq = ++inspectSeqRef.current;
    async function inspect() {
      setChecking(true);
      setError("");
      setSummary(undefined);
      try {
        const { delivery: next } = await flow().dispatchCommand({ type: "ticket.epic.delivery.inspect", projectId, epicId });
        if (signal.aborted || seq !== inspectSeqRef.current) return;
        setDelivery(next);
        onDeliveryChangeRef.current?.(next);
        if ((showStatus || open) && next.worktreeId &&
            (next.status === "ready" || next.status === "conflict" || next.status === "base_dirty")) {
          const changes = await readSummary(next, signal);
          if (!signal.aborted && seq === inspectSeqRef.current) setSummary(changes);
        }
      } catch (err) {
        if (!signal.aborted && seq === inspectSeqRef.current) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal.aborted && seq === inspectSeqRef.current) setChecking(false);
      }
    }
    void inspect();
    return () => controller.abort();
  }, [projectId, epicId, worktreesKey, liveWorktreesKey, allDone, showStatus, open, autoRun?.status, landed, syncing, revision]);

  const strategy = delivery?.policy.autoLand ? "auto" : prOnly ? "pr" : "manual";
  const pr = strategy === "pr";
  const autoResolveConflicts = Boolean(delivery?.policy.autoResolveConflicts);
  const busy = syncing || checking || saving;
  const changeStrategy = async (value: string) => {
    setSaving(true);
    try {
      const { policy } = await flow().dispatchCommand({
        type: "ticket.epic.policy.set", projectId, epicId, policy: { autoLand: value === "auto" },
      });
      setDelivery(prev => prev && { ...prev, policy });
      setPrOnly(value === "pr");
      try {
        if (value === "pr") localStorage.setItem(prefKey, "1");
        else localStorage.removeItem(prefKey);
      } catch {
        notice("本机无法保存 PR 偏好，本次选择仅在当前看板生效。");
      }
    } finally {
      setSaving(false);
    }
  };

  const toggleAutoResolve = async (enabled: boolean) => {
    setSaving(true);
    try {
      const { policy } = await flow().dispatchCommand({
        type: "ticket.epic.policy.set", projectId, epicId, policy: { autoResolveConflicts: enabled },
      });
      setDelivery(prev => prev && { ...prev, policy });
      notice(enabled ? `${epicId} 已开启 AI 自动变基解冲突` : `${epicId} 已关闭 AI 自动变基解冲突`);
    } finally {
      setSaving(false);
    }
  };

  const refresh = () => {
    setChecking(true);
    setRevision(n => n + 1);
  };
  const showDialog = () => {
    setOpen(true);
    if (!liveTrain) refresh();
  };

  const archiveWorktree = async () => {
    if (archiving || !delivery) return;
    setArchiving(true);
    try {
      const { delivery: next } = await flow().dispatchCommand({
        type: "ticket.epic.cleanup", projectId, epicId,
      });
      setDelivery(next);
      onDeliveryChangeRef.current?.(next);
      setSummary(undefined);
      notice(next.cleanupError || `${epicId} 隔离工作树已归档清理`);
      refresh();
    } finally {
      setArchiving(false);
    }
  };

  const ready = !liveTrain && delivery?.status === "ready";
  const isLanded = !liveTrain && delivery?.status === "landed";
  const canAutoResolveConflict = !liveTrain && !pr && delivery?.status === "conflict" &&
    autoResolveConflicts && !delivery.hasUncommittedChanges;
  const hasLocalWt = hasLiveIsolatedWorktree(delivery, worktrees);
  const canArchive = canArchiveLandedWorktree(delivery, worktrees, liveTrain);
  const action = pr ? "创建 PR" : nonDefaultBase ? "合入基准分支" : "合入主分支";
  const remoteAction = uploadMode === "direct_main"
    ? (delivery?.gitDelivery ? "再次直推远端" : `直推远端 ${defaultBranch ?? "main"}`)
    : (delivery?.gitDelivery ? "重新抽分支提 PR" : "抽干净分支提 PR");
  const status = liveTrain
    ? trainChipLabel(liveTrain, projectTrain.length)
    : nonDefaultBase && delivery?.status === "base_dirty"
      ? "基准分支有未提交改动"
      : delivery
        ? statusText(delivery, pr, hasLocalWt, null, projectTrain.length)
        : "代码预检中…";
  const chipStatus = liveTrain
    ? (liveTrain.phase === "ai_resolving" ? "ai_resolving" : "train")
    : error
      ? "blocked"
      : delivery?.status === "landed"
        ? "landed"
        : activePr
          ? (activePr.state === "MERGED" ? "landed" : "pr_open")
          : delivery?.status;
  const chipTitle = liveTrain
    ? [
        TRAIN_PHASE_DETAIL[liveTrain.phase],
        `队列第 ${liveTrain.position}/${Math.max(projectTrain.length, liveTrain.position)} 位`,
        liveTrain.branch,
        liveTrain.conflictFiles?.length ? `冲突文件：${liveTrain.conflictFiles.join("、")}` : "",
      ].filter(Boolean).join(" · ")
    : error || delivery?.cleanupError || delivery?.reason || [
        status,
        activePr?.title,
        delivery?.branch,
        delivery?.landedCommit,
      ].filter(Boolean).join(" · ");

  return <div className="epic-delivery" role="group" aria-label={`${epicId} 代码交付`}>
    {(showStatus || error) && (
      <button type="button" className="epic-delivery-chip" data-status={chipStatus}
        title={chipTitle}
        disabled={saving} onClick={showDialog}>
        {liveTrain ? (
          liveTrain.phase === "ai_resolving"
            ? <Sparkles size={12} className="animate-pulse"/>
            : <LoaderCircle className="animate-spin" size={12}/>
        ) : checking ? <LoaderCircle className="animate-spin" size={12}/> :
          delivery?.status === "landed" ? <CheckCircle2 size={12}/> :
          activePr ? <GitPullRequest size={12}/> : <GitBranch size={12}/>}
        {!liveTrain && error && (!delivery || ready) ? "预检失败 · 重试" : status}
        {(ready || Boolean(liveTrain)) && !activePr && (liveTrain?.branch ?? delivery?.branch) &&
          <span className="truncate">{liveTrain?.branch ?? delivery?.branch}</span>}
        {ready && !activePr && summary && <span>{summary.changedFiles.length} 个文件</span>}
        {!liveTrain && error && delivery && !ready && <AlertTriangle size={12}/>}
      </button>
    )}
    {activePr && !liveTrain && (
      <a
        className="epic-autorun-btn is-pr-link"
        href={activePr.url}
        target="_blank"
        rel="noopener noreferrer"
        title={`打开 PR #${activePr.number}${activePr.title ? ` · ${activePr.title}` : ""}`}
      >
        <GitPullRequest size={12}/>
        <span>{isLanded ? prStatusLabel(activePr) : `打开 PR #${activePr.number}`}</span>
        <ExternalLink size={11}/>
      </a>
    )}
    {delivery?.gitDelivery && (
      <TicketGitDeliveryBadge
        delivery={delivery.gitDelivery}
        compact
        onClick={e => {
          e.stopPropagation();
          showDialog();
        }}
      />
    )}
    {liveTrain?.phase === "ai_resolving" && liveTrain.sessionId && liveTrain.worktreeId && (
      <button
        type="button"
        className="epic-autorun-btn is-ai-train"
        title="打开合入列车正在运行的 AI 变基解冲突会话"
        onClick={() => openChat(liveTrain.worktreeId!, liveTrain.sessionId!)}
      >
        <Sparkles size={11}/>
        <span>查看 AI 解冲突</span>
      </button>
    )}
    {canArchive && (
      <button
        type="button"
        className="epic-autorun-btn is-archive"
        disabled={busy || archiving || running}
        title="该母单改动已确认合入目标分支，一键归档并清理本地隔离工作树及临时分支"
        onClick={() => report(archiveWorktree())}
      >
        {archiving ? <LoaderCircle size={11} className="animate-spin"/> : <Archive size={11}/>}
        <span>{archiving ? "归档中…" : "一键归档工作树"}</span>
      </button>
    )}
    <select className="epic-delivery-policy" aria-label={`${epicId} 落地策略`} value={delivery ? strategy : ""}
      disabled={busy || !delivery || open || Boolean(liveTrain)}
      title="本机策略 · 安全自动合入在连跑结束且校验通过后执行，手动交付需先完成子单验收"
      onChange={e => report(changeStrategy(e.target.value))}>
      {!delivery && <option value="">{checking ? "读取策略…" : "策略不可用"}</option>}
      <option value="manual">验收后一键合入</option>
      <option value="auto">安全自动合入</option>
      <option value="pr">仅创建 PR</option>
    </select>
    {!pr && delivery && delivery.status !== "landed" && (
      <label
        className="epic-delivery-toggle"
        data-active={autoResolveConflicts}
        title="合入遇到冲突时进入串行合入列车，由 AI 在隔离工作树执行 1 轮受控变基解冲突与编译校验门禁；门禁失败自动无损回滚并转人工决策"
      >
        <input
          type="checkbox"
          aria-label={`${epicId} AI 自动解冲突`}
          checked={autoResolveConflicts}
          disabled={busy || open || Boolean(liveTrain)}
          onChange={e => report(toggleAutoResolve(e.target.checked))}
        />
        <Sparkles size={11}/>
        <span>AI 解冲突</span>
      </label>
    )}
    {allDone && !liveTrain && (ready || canAutoResolveConflict) && !(pr && activePr) && activePr?.state !== "MERGED" && (
      <button type="button" className="epic-autorun-btn is-start" disabled={busy || running} onClick={showDialog}>
        {pr ? <GitPullRequest size={12}/> : canAutoResolveConflict ? <Sparkles size={12}/> : <GitMerge size={12}/>}
        {canAutoResolveConflict ? "AI 解冲突并合入" : action}
      </button>
    )}
    {isLanded && project?.isGitRepo && !(uploadMode === "branch_pr" && activePr) && (
      <button type="button" className="epic-autorun-btn is-upload" disabled={busy || running} onClick={showDialog}>
        {uploadMode === "branch_pr" ? <GitPullRequest size={12}/> : <Upload size={12}/>}{remoteAction}
      </button>
    )}
    {open && <EpicLandDialog epic={epic} siblings={siblings} delivery={delivery} summary={summary} action={action} status={status}
      pr={pr} checking={busy} error={error} canSubmit={allDone && !running} train={liveTrain} refresh={refresh}
      close={() => setOpen(false)}
      onPolicyChange={policy => setDelivery(prev => prev && { ...prev, policy })}
      onLandStart={() => {
        inspectSeqRef.current += 1;
        activeDialogLandRef.current = true;
        suppressTrainInspectRef.current = true;
      }}
      onLandEnd={() => {
        activeDialogLandRef.current = false;
        lastDialogLandEndAtRef.current = Date.now();
        if (!wasInTrain.current) {
          suppressTrainInspectRef.current = false;
        }
      }}
      onResult={next => {
        inspectSeqRef.current += 1;
        const wasLanded = delivery?.status === "landed";
        const keepSummary = next.status !== "landed" &&
          next.worktreeId === delivery?.worktreeId &&
          next.headCommit === delivery?.headCommit;
        setDelivery(next);
        onDeliveryChangeRef.current?.(next);
        if (!keepSummary) setSummary(undefined);
        if (next.status === "landed" && !wasLanded) {
          if (isRemotePrConfirmedLanded(next)) {
            setOpen(false);
          } else if (isEquivalentLanded(next) && !next.cleanedUp) {
            notice(`${epicId} 已识别为 Squash/等价已合入，可一键归档清理隔离工作树`);
          } else {
            notifyLanded(next, summary);
            if (!project?.isGitRepo) setOpen(false);
          }
        }
      }}/>}
  </div>;
}

function CommitList({ state, summary, siblings }: {
  state: EpicDeliveryState; summary?: Summary; siblings: TeamTicketRecord[];
}) {
  const events = useFlowStore(s => s.snapshot.recentEvents);
  const commits = new Map<string, string>();
  const head = state.headCommit ?? summary?.headCommit;
  if (head && head !== (summary?.baseCommit ?? state.baseCommit)) commits.set(head, "分支最新提交");
  for (const { type, entityId, payload } of events) {
    if (type !== "worktree.committed" || entityId !== state.worktreeId ||
        payload.branch !== state.branch || (payload.epicId && payload.epicId !== state.epicId) ||
        typeof payload.commitSha !== "string") continue;
    const ticket = siblings.find(t => t.id === payload.ticketId);
    commits.set(payload.commitSha, ticket ? `${ticket.id} · ${ticket.title}` : "工作树提交");
  }
  return <section>
    <h3>提交列表 <small>分支头与 Flow 近期记录</small></h3>
    {commits.size ? <ul className="epic-land-list">
      {[...commits].map(([sha, label]) => <li key={sha}>
        <code title={sha}>{sha.slice(0, 8)}</code><span className="truncate" title={label}>{label}</span>
      </li>)}
    </ul> : <p>暂无可显示的提交记录</p>}
  </section>;
}

function ChangeSummary({ summary }: { summary: Summary }) {
  const { changedFiles, truncated } = summary;
  const additions = changedFiles.reduce((n, f) => n + f.additions, 0);
  const deletions = changedFiles.reduce((n, f) => n + f.deletions, 0);
  return <section>
    <h3>改动摘要 <small>隔离工作树累计 · {changedFiles.length} 个文件</small>
      <span className="epic-additions">+{additions}</span><span className="epic-deletions">−{deletions}</span>
    </h3>
    <ul className="epic-land-list">
      {changedFiles.map(f => <li key={f.path}>
        <code className="truncate" title={f.path}>{f.path}</code>
        <span className="epic-additions">+{f.additions}</span><span className="epic-deletions">−{f.deletions}</span>
      </li>)}
    </ul>
    {truncated && <p>部分文件预览已截断，行数统计可能不完整。</p>}
  </section>;
}

function MergeTrainQueueSection({
  entries,
  currentEpicId,
  onOpenSession,
}: {
  entries: MergeTrainEntry[];
  currentEpicId: string;
  onOpenSession: (worktreeId: string, sessionId: string) => void;
}) {
  if (!entries.length) return null;
  return <section className="epic-train-queue">
    <h3>合入列车队列 <small>项目级串行 · 共 {entries.length} 项</small></h3>
    <ul className="epic-land-list epic-train-list">
      {entries.map(entry => {
        const isCurrent = entry.epicId === currentEpicId;
        return <li key={`${entry.projectId}:${entry.epicId}`} className={isCurrent ? "is-current" : undefined}>
          <span className="epic-train-pos">#{entry.position}</span>
          <code>{entry.epicId}</code>
          {isCurrent && <span className="epic-train-self">当前</span>}
          {entry.branch && <code className="truncate" title={entry.branch}>{entry.branch}</code>}
          <span className="epic-train-phase" data-phase={entry.phase}>
            {entry.phase === "ai_resolving"
              ? <Sparkles size={11}/>
              : entry.position === 1 && entry.phase !== "queued"
                ? <LoaderCircle size={11} className="animate-spin"/>
                : null}
            {TRAIN_PHASE_SHORT[entry.phase]}
          </span>
          {entry.phase === "ai_resolving" && entry.sessionId && entry.worktreeId && (
            <button
              type="button"
              className="epic-train-link"
              onClick={() => onOpenSession(entry.worktreeId!, entry.sessionId!)}
            >
              <ExternalLink size={11}/>查看会话
            </button>
          )}
        </li>;
      })}
    </ul>
  </section>;
}

function remoteStrategyDescription(gitStatus: EpicGitStatusSnapshot): { title: string; body: string } {
  if (gitStatus.strategy === "direct_main") {
    return {
      title: `直推默认分支（${gitStatus.selectedRemote ?? "origin"}/${gitStatus.targetBranch}）`,
      body: "母单已合入本地默认分支，将预检远端快进状态并直接推送本地默认分支（严禁强制推送）。",
    };
  }
  if (gitStatus.strategy === "cherry_pick_pr") {
    return {
      title: `按 landedCommit 抽干净 PR 分支（${gitStatus.targetBranch}）`,
      body: `将在临时隔离工作树基于最新 ${gitStatus.selectedRemote ?? "origin"}/${gitStatus.defaultBranch} 切出干净分支，cherry-pick ${gitStatus.landedCommit?.slice(0, 8) ?? ""} 推送远端并返回一键建 PR 链接，完成后自动清理临时工作树。`,
    };
  }
  return {
    title: `隔离工作树变基校验后推送提 PR（${gitStatus.targetBranch}）`,
    body: `将基于最新 ${gitStatus.selectedRemote ?? "origin"}/${gitStatus.defaultBranch} ${gitStatus.needsRebase ? "自动变基并重跑验收命令" : "完成预检"}后推送特性分支，全程不污染本地 ${gitStatus.defaultBranch}。`,
  };
}

async function resolveConflict(state: EpicDeliveryState) {
  const snapshot = flow().snapshot;
  const wt = snapshot.worktrees.find(w => w.id === state.worktreeId && w.projectId === state.projectId);
  if (!wt || wt.isMainCheckout || wt.status === "archived" || wt.branch !== state.branch ||
      wt.baseRef !== state.baseBranch || !state.baseCommit || state.status !== "conflict") {
    throw new Error("隔离工作树已变化，请重新预检。");
  }
  const agent = chooseAgent(snapshot.installedAgents, agentPreferences(snapshot).preferred, "chat");
  if (!agent) throw new Error("没有可用的聊天智能体，请先在设置中启用。");
  const { session } = await flow().dispatchCommand({
    type: "session.create", worktreeId: wt.id, providerId: agent.providerId, surface: "chat",
    title: `${state.epicId} · 解决变基冲突`,
  });
  const prompt = [
    `请仅在当前母单 ${state.epicId} 的隔离工作树 ${wt.branch} 中解决变基冲突。`,
    `基准分支 ${wt.baseRef}，预检提交 ${state.baseCommit}。冲突文件：${JSON.stringify(state.conflictFiles)}`,
    "先检查 Git 状态并保护已有改动。若尚未变基或变基已中止，请确认基准未变化后再变基；若正在变基，请解决冲突后继续。",
    "不要改动主工作区、推送或合入。遇到不确定的改动请先询问。完成后运行验收并说明结果，由我重新预检合入。",
  ].join("\n");
  openChat(wt.id, session.id);
  report(flow().dispatchCommand({ type: "session.send", sessionId: session.id, prompt }));
}

export function EpicLandDialog({
  epic, siblings, delivery, summary, action, status, pr, checking, error, canSubmit, train,
  refresh, close, onResult, onPolicyChange, onLandStart, onLandEnd,
}: {
  epic: TicketEpicRecord;
  siblings: TeamTicketRecord[];
  delivery?: EpicDeliveryState;
  summary?: Summary;
  action: string;
  status: string;
  pr: boolean;
  checking: boolean;
  error: string;
  canSubmit: boolean;
  train?: MergeTrainEntry | null;
  refresh: () => void;
  close: () => void;
  onResult: (delivery: EpicDeliveryState) => void;
  onPolicyChange?: (policy: EpicLandPolicy) => void;
  onLandStart?: () => void;
  onLandEnd?: () => void;
}) {
  const worktrees = useFlowStore(s => s.snapshot.worktrees);
  const project = useFlowStore(s => s.snapshot.projects.find(p => p.id === epic.projectId));
  const storeTrains = useFlowStore(s => s.snapshot.mergeTrains);
  const projectTrain = (storeTrains ?? [])
    .filter(e => e.projectId === epic.projectId)
    .sort((a, b) => a.position - b.position);
  const liveTrain = train !== undefined
    ? train
    : (projectTrain.find(e => e.epicId === epic.id) ?? delivery?.train ?? null);
  const visibleQueue = projectTrain.length
    ? projectTrain
    : (liveTrain ? [liveTrain] : []);

  const [mode, setMode] = useState<EpicLandPolicy["mode"]>();
  const [cleanup, setCleanup] = useState<boolean>();
  const [autoResolveOverride, setAutoResolveOverride] = useState<boolean>();
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [confirmingForceArchive, setConfirmingForceArchive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState("");
  const [gitStatus, setGitStatus] = useState<EpicGitStatusSnapshot | null>(null);
  const [gitChecking, setGitChecking] = useState(false);
  const [gitError, setGitError] = useState("");
  const [selectedRemote, setSelectedRemote] = useState<string | undefined>(undefined);
  const [targetBranchInput, setTargetBranchInput] = useState("");
  const [appliedTargetBranch, setAppliedTargetBranch] = useState<string | undefined>(undefined);
  const fallbackPrDraft = useMemo(() => buildEpicPrDraft(epic, siblings), [epic, siblings]);
  const [prTitle, setPrTitle] = useState(() => fallbackPrDraft.title);
  const [prBody, setPrBody] = useState(() => fallbackPrDraft.body);
  const [prDraft, setPrDraft] = useState(false);
  const [prTitleDirty, setPrTitleDirty] = useState(false);
  const [prBodyDirty, setPrBodyDirty] = useState(false);
  const prTitleDirtyRef = useRef(false);
  const prBodyDirtyRef = useRef(false);
  prTitleDirtyRef.current = prTitleDirty;
  prBodyDirtyRef.current = prBodyDirty;
  const deliveryRef = useRef(delivery);
  deliveryRef.current = delivery;
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;
  const gitSeqRef = useRef(0);

  useEffect(() => {
    setAutoResolveOverride(undefined);
  }, [delivery?.policy.autoResolveConflicts]);

  useEffect(() => {
    setConfirmingForceArchive(false);
  }, [delivery?.status, delivery?.worktreeId, delivery?.headCommit]);

  useEffect(() => {
    if (!prTitleDirtyRef.current) setPrTitle(gitStatus?.suggestedPrTitle ?? fallbackPrDraft.title);
    if (!prBodyDirtyRef.current) setPrBody(gitStatus?.suggestedPrBody ?? fallbackPrDraft.body);
  }, [fallbackPrDraft, gitStatus?.suggestedPrTitle, gitStatus?.suggestedPrBody]);

  const selectedMode = mode ?? delivery?.policy.mode ?? "squash";
  const cleanupWorktree = cleanup ?? delivery?.policy.cleanupWorktree ?? false;
  const autoResolveConflicts = autoResolveOverride ?? Boolean(delivery?.policy.autoResolveConflicts);
  const ready = !liveTrain && delivery?.status === "ready";
  const landed = !liveTrain && delivery?.status === "landed";
  const activePr = activePullRequest(gitStatus?.pullRequest ?? delivery?.pullRequest);
  const showRemotePanel = Boolean(!liveTrain && (Boolean(project?.isGitRepo) || !landed) && (landed || pr || Boolean(activePr)));
  const equivalentLanded = !liveTrain && isEquivalentLanded(delivery);
  const remotePrLanded = !liveTrain && isRemotePrConfirmedLanded(delivery);
  const hasLocalWt = hasLiveIsolatedWorktree(delivery, worktrees);
  const canArchive = canArchiveLandedWorktree(delivery, worktrees, liveTrain);
  const canForceArchive = canForceArchiveRemoteMergedWorktree(delivery, worktrees, liveTrain);
  const canAutoResolveLand = !liveTrain && !pr && delivery?.status === "conflict" &&
    autoResolveConflicts && !delivery.hasUncommittedChanges;
  const advanced = !pr && ready && summary && summary.baseCommit !== delivery.baseCommit;
  const commands = [...new Set([...siblings.map(t => t.verifyCommand?.trim()), delivery?.policy.verifyCommand?.trim()].filter(Boolean))];
  const busy = checking || submitting || archiving || gitChecking || savingPolicy;
  const checkStatus = liveTrain
    ? (liveTrain.phase === "ai_resolving" ? "ai_resolving" : "train")
    : activePr && !landed
      ? (activePr.state === "MERGED" ? "landed" : "pr_open")
      : delivery?.status;
  const checkText = liveTrain
    ? TRAIN_PHASE_DETAIL[liveTrain.phase]
    : error
      ? "预检失败"
      : activePr && !landed
        ? prStatusLabel(activePr)
        : ready
          ? "预检通过"
          : remotePrLanded
            ? (delivery?.cleanedUp || !hasLocalWt ? "远端 PR 已合入 · 工作树已归档" : "远端 PR 已合入 · 可一键归档工作树")
            : equivalentLanded
              ? (delivery?.cleanedUp || !hasLocalWt ? "Squash/等价已合入 · 工作树已归档" : "Squash/等价已合入 · 可一键归档工作树")
              : status;
  const disabled = busy || Boolean(liveTrain) || !canSubmit ||
    (!ready && !canAutoResolveLand) || !summary || !!error || !!failure ||
    Boolean(pr && delivery?.hasUncommittedChanges);

  const loadGitStatus = useCallback(
    async (opts?: { remote?: string; targetBranch?: string; keepFailure?: boolean }) => {
      const seq = ++gitSeqRef.current;
      setGitChecking(true);
      setGitError("");
      if (!opts?.keepFailure) setFailure("");
      try {
        const next = await flow().dispatchCommand({
          type: "ticket.epic.git.status",
          projectId: epic.projectId,
          epicId: epic.id,
          ...(opts?.remote ? { remote: opts.remote } : {}),
          ...(opts?.targetBranch ? { targetBranch: opts.targetBranch } : {}),
        });
        if (seq !== gitSeqRef.current) return;
        setGitStatus(next);
        setSelectedRemote(next.selectedRemote);
        setTargetBranchInput(next.targetBranch);
        setAppliedTargetBranch(next.targetBranch);
        if (!prTitleDirtyRef.current && next.suggestedPrTitle) {
          setPrTitle(next.suggestedPrTitle);
        }
        if (!prBodyDirtyRef.current && next.suggestedPrBody) {
          setPrBody(next.suggestedPrBody);
        }
        const currentDelivery = deliveryRef.current;
        if (
          currentDelivery &&
          next.pullRequest &&
          (currentDelivery.pullRequest?.number !== next.pullRequest.number ||
            currentDelivery.pullRequest?.state !== next.pullRequest.state ||
            currentDelivery.pullRequest?.url !== next.pullRequest.url)
        ) {
          onResultRef.current({ ...currentDelivery, pullRequest: next.pullRequest });
        }
      } catch (err) {
        if (seq !== gitSeqRef.current) return;
        setGitError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === gitSeqRef.current) setGitChecking(false);
      }
    },
    [epic.id, epic.projectId]
  );

  useEffect(() => {
    if (!showRemotePanel) return;
    void loadGitStatus();
    return () => {
      gitSeqRef.current++;
    };
  }, [showRemotePanel, landed, delivery?.landedCommit, delivery?.headCommit, loadGitStatus]);

  const currentPolicy: ProjectGitDeliveryPolicy =
    gitStatus?.policy ?? project?.gitDeliveryPolicy ?? { uploadMode: "branch_pr" };

  const switchPolicyMode = async (nextMode: GitUploadMode) => {
    if (busy || currentPolicy.uploadMode === nextMode) return;
    setSavingPolicy(true);
    setFailure("");
    setGitError("");
    try {
      const nextPolicy: ProjectGitDeliveryPolicy = {
        uploadMode: nextMode,
        ...(currentPolicy.remoteName ? { remoteName: currentPolicy.remoteName } : {}),
        ...(currentPolicy.branchPrefix ? { branchPrefix: currentPolicy.branchPrefix } : {}),
      };
      await flow().dispatchCommand({
        type: "project.update",
        projectId: epic.projectId,
        gitDeliveryPolicy: nextPolicy,
      });
      await loadGitStatus({ remote: selectedRemote });
      notice(
        nextMode === "direct_main"
          ? "已切换项目交付规范为「直推默认分支 (direct_main)」"
          : "已切换项目交付规范为「特性分支提 PR (branch_pr)」"
      );
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPolicy(false);
    }
  };

  const applyTargetBranch = (branchValue?: string) => {
    const clean = (branchValue ?? targetBranchInput).trim();
    if (!clean || busy) return;
    setTargetBranchInput(clean);
    void loadGitStatus({ remote: selectedRemote, targetBranch: clean });
  };

  const targetBranchUnapplied = Boolean(
    gitStatus && targetBranchInput.trim() && targetBranchInput.trim() !== gitStatus.targetBranch
  );

  const canAutoCreatePr = Boolean(
    gitStatus &&
      gitStatus.strategy !== "direct_main" &&
      gitStatus.githubRepo &&
      !activePr
  );
  const showPrEditor = Boolean(
    gitStatus &&
      gitStatus.strategy !== "direct_main" &&
      !activePr &&
      (canAutoCreatePr || pr || Boolean(gitStatus.suggestedPrTitle))
  );
  const prTitleError = canAutoCreatePr
    ? !prTitle.trim()
      ? "请填写单行 PR 标题。"
      : /[\r\n]/.test(prTitle)
        ? "PR 标题不能包含换行符。"
        : prTitle.length > 256
          ? "PR 标题不能超过 256 个字符。"
          : ""
    : "";

  const remoteDisabled = Boolean(
    busy ||
      (!landed && !canSubmit) ||
      !gitStatus ||
      !gitStatus.canPush ||
      !gitStatus.selectedRemote ||
      targetBranchUnapplied ||
      !!prTitleError ||
      !!gitError
  );

  const persistAutoResolve = async (enabled: boolean) => {
    setSavingPolicy(true);
    setFailure("");
    try {
      const { policy } = await flow().dispatchCommand({
        type: "ticket.epic.policy.set",
        projectId: epic.projectId,
        epicId: epic.id,
        policy: { autoResolveConflicts: enabled },
      });
      setAutoResolveOverride(Boolean(policy.autoResolveConflicts));
      onPolicyChange?.(policy);
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPolicy(false);
    }
  };

  const archive = async (forceRemoteMerged = false) => {
    if (archiving || busy || !delivery) return;
    setArchiving(true);
    setFailure("");
    try {
      const { delivery: next } = await flow().dispatchCommand({
        type: "ticket.epic.cleanup",
        projectId: epic.projectId,
        epicId: epic.id,
        ...(forceRemoteMerged ? { forceRemoteMerged: true } : {}),
      });
      setConfirmingForceArchive(false);
      onResult(next);
      notice(
        next.cleanupError ||
          (forceRemoteMerged
            ? `${epic.id} 已确认远端 PR 合入，隔离工作树已强制归档清理`
            : `${epic.id} 隔离工作树已归档清理`)
      );
      refresh();
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setArchiving(false);
    }
  };

  const submit = async () => {
    if (disabled || !delivery) return;
    setSubmitting(true);
    setFailure("");
    let landStarted = false;
    try {
      const target = { projectId: epic.projectId, epicId: epic.id };
      const { delivery: latest } = await flow().dispatchCommand({ type: "ticket.epic.delivery.inspect", ...target });
      // A dirty worktree can change without moving HEAD or changing the dirty flag.
      const current = latest.status === "ready" && latest.hasUncommittedChanges ? await readSummary(latest) : undefined;
      const snapshot = flow().snapshot;
      const tickets = snapshot.teamTickets.filter(t => t.projectId === epic.projectId && t.epicId === epic.id);
      if (!snapshot.ticketEpics.some(e => e.projectId === epic.projectId && e.id === epic.id && e.createdAt === epic.createdAt) ||
          tickets.length !== siblings.length || tickets.some(t => t.status !== "done")) {
        setFailure("母单或子单状态已变化，请重新核对验收进度。");
        return;
      }
      const statusStillValid = latest.status === "ready" ||
        (canAutoResolveLand && latest.status === "conflict" && !latest.hasUncommittedChanges);
      if (!statusStillValid || latest.worktreeId !== delivery.worktreeId || latest.branch !== delivery.branch ||
          latest.headCommit !== delivery.headCommit || latest.baseCommit !== delivery.baseCommit ||
          latest.baseBranch !== delivery.baseBranch || latest.baseWorktreeId !== delivery.baseWorktreeId ||
          latest.hasUncommittedChanges !== delivery.hasUncommittedChanges || (pr && latest.policy.autoLand) ||
          latest.policy.verifyCommand !== delivery.policy.verifyCommand ||
          (current && (current.dirtyDiff !== summary.dirtyDiff ||
            JSON.stringify(current.changedFiles) !== JSON.stringify(summary.changedFiles)))) {
        onResult(latest);
        setFailure("预检结果已变化，请重新预检并核对改动。");
        return;
      }
      landStarted = true;
      onLandStart?.();
      const result = await flow().dispatchCommand({
        type: "ticket.epic.land",
        ...target,
        mode: selectedMode,
        cleanupWorktree,
        autoResolveConflicts,
      });
      onResult(result.delivery);
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      if (landStarted) onLandEnd?.();
      setSubmitting(false);
    }
  };

  const submitRemotePush = async () => {
    if (remoteDisabled || !gitStatus) return;
    setSubmitting(true);
    setFailure("");
    try {
      const res = await flow().dispatchCommand({
        type: "ticket.epic.git.push",
        projectId: epic.projectId,
        epicId: epic.id,
        revision: gitStatus.revision,
        remote: gitStatus.selectedRemote,
        targetBranch: gitStatus.targetBranch,
        ...(canAutoCreatePr
          ? {
              createPr: true,
              prTitle: prTitle.trim(),
              prBody,
              prDraft,
            }
          : {}),
      });
      onResult(res.delivery);
      if (res.pullRequest) {
        notice(
          `${epic.id} 已创建 PR #${res.pullRequest.number}${res.pullRequest.title ? ` · ${res.pullRequest.title}` : ""}`
        );
      } else {
        notice(
          `${epic.id} 已推送至 ${res.gitDelivery.remote}/${res.gitDelivery.branch} · ${res.gitDelivery.commitSha.slice(0, 7)}`
        );
      }
      await loadGitStatus({
        remote: res.gitDelivery.remote,
        targetBranch: res.gitDelivery.branch,
      });
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
      await loadGitStatus({
        remote: gitStatus.selectedRemote,
        targetBranch: gitStatus.targetBranch,
        keepFailure: true,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const persistedDelivery = delivery?.gitDelivery ?? gitStatus?.latestDelivery;
  const strategyMeta = gitStatus ? remoteStrategyDescription(gitStatus) : null;
  const remoteButtonLabel = submitting
    ? (canAutoCreatePr ? "创建 PR 中…" : "推送中…")
    : gitStatus?.strategy === "direct_main"
      ? `直推 ${gitStatus.selectedRemote ?? "origin"}/${gitStatus.targetBranch}`
      : canAutoCreatePr && gitStatus
        ? gitStatus.strategy === "cherry_pick_pr"
          ? (gitStatus.upToDateWithDelivery ? "创建 PR" : "抽干净分支并创建 PR")
          : gitStatus.needsRebase
            ? "变基校验并创建 PR"
            : gitStatus.remoteBranchExists && gitStatus.ahead === 0 && gitStatus.behind === 0
              ? "创建 PR"
              : "推送并创建 PR"
        : gitStatus?.strategy === "cherry_pick_pr"
          ? "抽干净分支并推送提 PR"
          : gitStatus?.needsRebase
            ? "变基校验并推送提 PR"
            : "推送特性分支提 PR";

  const activeTrainStepIdx = liveTrain ? TRAIN_STEPS.findIndex(s => s.phase === liveTrain.phase) : -1;
  const visibleTrainSteps = liveTrain
    ? TRAIN_STEPS.filter(s => s.phase !== "ai_resolving" || liveTrain.autoResolveConflicts || liveTrain.phase === "ai_resolving")
    : [];
  const dialogTitle = liveTrain ? "合入列车进度" : landed ? (showRemotePanel ? "代码交付与远端上传" : "代码交付详情") : action;
  const branchName = liveTrain?.branch ?? delivery?.branch;
  const baseBranchName = liveTrain?.baseBranch ?? delivery?.baseBranch;

  return <Modal title={dialogTitle} width={620}
    close={() => { if ((!submitting || Boolean(liveTrain)) && !archiving) close(); }}>
    <div className="form-body epic-land">
      <div>
        <strong>{epic.id} · {epic.title}</strong>
        {branchName && <div className="epic-land-branches">
          <GitBranch size={13}/><code>{branchName}</code> → <code>{baseBranchName}</code>
        </div>}
      </div>
      <section className="epic-land-check" data-status={checkStatus} aria-live="polite">
        <h3>
          {checking && !liveTrain ? "正在预检…" : checkText}
          <button type="button" className="epic-autorun-btn" disabled={busy || Boolean(liveTrain)}
            onClick={() => {
              setFailure("");
              refresh();
              if (showRemotePanel) void loadGitStatus({ remote: selectedRemote, targetBranch: appliedTargetBranch });
            }}>
            <RefreshCw size={12} className={(checking || gitChecking) && !liveTrain ? "animate-spin" : ""}/>重新预检
          </button>
        </h3>
        {liveTrain && <>
          <ol className="epic-train-steps" aria-label="合入列车阶段进度">
            {visibleTrainSteps.map(step => {
              const stepIdx = TRAIN_STEPS.findIndex(s => s.phase === step.phase);
              const state = stepIdx < activeTrainStepIdx ? "done" : stepIdx === activeTrainStepIdx ? "active" : "pending";
              return <li key={step.phase} data-state={state} data-phase={step.phase}>
                {state === "active" && (step.phase === "ai_resolving"
                  ? <Sparkles size={11}/>
                  : <LoaderCircle size={11} className="animate-spin"/>)}
                {state === "done" && <CheckCircle2 size={11}/>}
                <span>{step.label}</span>
              </li>;
            })}
          </ol>
          <p>
            当前位于项目串行合入队列第 <strong>{liveTrain.position}</strong> 位
            {visibleQueue.length > 1 ? `（共 ${visibleQueue.length} 项排队）` : ""}
            · {liveTrain.autoResolveConflicts ? "已开启 AI 受控变基解冲突与门禁校验" : "未开启 AI 自动解冲突"}
          </p>
          {liveTrain.conflictFiles && liveTrain.conflictFiles.length > 0 && (
            <ul className="epic-land-list">
              {liveTrain.conflictFiles.map(path => <li key={path}><code>{path}</code></li>)}
            </ul>
          )}
          {liveTrain.sessionId && liveTrain.worktreeId && (
            <div className="epic-land-inline-actions">
              <button
                type="button"
                className="epic-autorun-btn is-ai-train"
                onClick={() => { openChat(liveTrain.worktreeId!, liveTrain.sessionId!); close(); }}
              >
                <Sparkles size={12}/>打开 AI 变基解冲突会话
              </button>
            </div>
          )}
        </>}
        {!liveTrain && !checking && delivery && <>
          {delivery.reason && <p>{delivery.reason}</p>}
          {delivery.rolledBackTo && (
            <p className="epic-land-warning">
              已无损回滚至 <code>{delivery.rolledBackTo.slice(0, 8)}</code>，等待人工确认或处理冲突。
            </p>
          )}
          {delivery.conflictFiles.length > 0 && <ul className="epic-land-list">
            {delivery.conflictFiles.map(path => <li key={path}><code>{path}</code></li>)}
          </ul>}
          {(delivery.status === "base_dirty" || delivery.status === "conflict" || delivery.aiConflictSessionId || delivery.gateId || canForceArchive) && (
            <div className="epic-land-inline-actions">
              {delivery.status === "base_dirty" && delivery.baseWorktreeId && (
                <button type="button" className="epic-autorun-btn" disabled={busy} onClick={() => {
                  flow().selectWorktree(delivery.baseWorktreeId!);
                  close();
                }}><GitBranch size={13}/>切换到基准工作区查看改动</button>
              )}
              {delivery.status === "conflict" && delivery.baseCommit && delivery.worktreeId && (
                <button type="button" className="epic-autorun-btn" disabled={busy} onClick={async () => {
                  setSubmitting(true);
                  try {
                    await resolveConflict(delivery);
                    close();
                  } catch (err) {
                    setFailure(err instanceof Error ? err.message : String(err));
                  } finally {
                    setSubmitting(false);
                  }
                }}><MessageSquare size={13}/>在隔离工作树中让智能体解冲突</button>
              )}
              {delivery.aiConflictSessionId && delivery.worktreeId && (
                <button type="button" className="epic-autorun-btn is-ai-train" disabled={busy} onClick={() => {
                  openChat(delivery.worktreeId!, delivery.aiConflictSessionId!);
                  close();
                }}><Sparkles size={12}/>查看上次 AI 解冲突会话</button>
              )}
              {delivery.gateId && (
                <button type="button" className="epic-autorun-btn" disabled={busy} onClick={() => {
                  flow().setActiveNav("inbox");
                  close();
                }}><ShieldAlert size={12}/>查看人工决策门禁</button>
              )}
              {canForceArchive && !confirmingForceArchive && (
                <button
                  type="button"
                  className="epic-autorun-btn is-archive"
                  disabled={busy}
                  title="若该母单已通过远端 PR（如 Squash 合并）合入主干，可显式确认后仅清理 Flow 托管隔离工作树与临时分支，不改动主干代码"
                  onClick={() => {
                    setFailure("");
                    setConfirmingForceArchive(true);
                  }}
                >
                  <Archive size={12}/>已通过远端 PR 合入 · 强制归档清理工作树
                </button>
              )}
            </div>
          )}
          {canForceArchive && confirmingForceArchive && (
            <div className="epic-land-force-archive" role="region" aria-label="确认远端 PR 已合入并强制归档清理">
              <p className="epic-land-warning">
                确认强制归档清理：仅移除 Flow 托管隔离工作树及本地分支 <code>{delivery.branch}</code>，<strong>不会改动主干代码或工作区</strong>。
                请确认该母单改动已通过远端 PR 合入主干（例如 Squash 合并后主干后续提交改到同文件导致本地预检冲突，或原基准分支已删除、本地工作树目录已失效）。
              </p>
              <div className="epic-land-inline-actions">
                <button
                  type="button"
                  className="epic-autorun-btn is-archive"
                  disabled={busy || archiving}
                  onClick={() => void archive(true)}
                >
                  {archiving ? <LoaderCircle size={12} className="animate-spin"/> : <Archive size={12}/>}
                  {archiving ? "强制归档清理中…" : "确认强制归档清理"}
                </button>
                <button
                  type="button"
                  className="epic-autorun-btn"
                  disabled={archiving}
                  onClick={() => setConfirmingForceArchive(false)}
                >
                  取消
                </button>
              </div>
            </div>
          )}
          {advanced && <>
            <p>基准已前进至 <code>{delivery.baseCommit?.slice(0, 8)}</code>。合入前会在隔离工作树中按需变基并重新校验。</p>
            {commands.length ? <ul className="epic-land-list">
              {commands.map(cmd => <li key={cmd}><code>{cmd}</code></li>)}
            </ul> : <p className="epic-land-warning">未配置验收命令，将仅检查 Git 状态和变基结果。</p>}
          </>}
          {canAutoResolveLand && (
            <p className="epic-land-hint">
              已启用 AI 自动解冲突：点击下方按钮将进入项目串行合入列车，由 AI 在隔离工作树执行 1 轮受控变基解冲突并通过编译校验门禁后合入；门禁失败将自动无损回滚。
            </p>
          )}
          {delivery.status === "conflict" && autoResolveConflicts && delivery.hasUncommittedChanges && (
            <p className="epic-land-warning">隔离工作树存在未提交改动，无法自动变基解冲突，请先提交后再试。</p>
          )}
          {landed && <p>
            {delivery.landedCommit} · {delivery.cleanupError || (delivery.cleanedUp ? "工作树已清理" : hasLocalWt ? "隔离工作树仍保留在本地" : "工作树已清理")}
          </p>}
          {!landed && !canSubmit && <p>请等待连跑结束并完成全部子单验收。</p>}
          {ready && delivery.hasUncommittedChanges && <p className="epic-land-warning">
            {pr ? "隔离工作树有未提交改动，请先提交后再变基并推送提 PR。" : "隔离工作树有未提交改动，合入时会一并提交，包括新增文件。"}
          </p>}
        </>}
        {(error || failure) && <p className="error-text" role="alert">{error || failure}</p>}
      </section>
      <MergeTrainQueueSection
        entries={visibleQueue}
        currentEpicId={epic.id}
        onOpenSession={(worktreeId, sessionId) => { openChat(worktreeId, sessionId); close(); }}
      />
      {!checking && !liveTrain && delivery?.worktreeId && !landed &&
        <CommitList state={delivery} summary={summary} siblings={siblings}/>}
      {!checking && !liveTrain && summary && !landed && <ChangeSummary summary={summary}/>}
      {showRemotePanel && (
        <section className="epic-remote-section" aria-label="远端上传与 PR">
          <div className="git-upload-policy-grid" role="radiogroup" aria-label="选择项目级 Git 交付规范">
            <button
              type="button"
              role="radio"
              aria-checked={currentPolicy.uploadMode === "branch_pr"}
              className={"git-upload-policy-card" + (currentPolicy.uploadMode === "branch_pr" ? " is-active" : "")}
              disabled={busy}
              onClick={() => void switchPolicyMode("branch_pr")}
            >
              <div className="git-upload-policy-title">
                <GitPullRequest size={13}/>
                <strong>特性分支提 PR</strong>
                <code>branch_pr</code>
              </div>
              <span>{landed ? "基于最新远端主干抽干净分支 cherry-pick 并提 PR" : "基于最新远端主干变基校验后推特性分支，不污染本地主干"}</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={currentPolicy.uploadMode === "direct_main"}
              className={"git-upload-policy-card" + (currentPolicy.uploadMode === "direct_main" ? " is-active" : "")}
              disabled={busy}
              onClick={() => void switchPolicyMode("direct_main")}
            >
              <div className="git-upload-policy-title">
                <GitBranch size={13}/>
                <strong>直推默认分支</strong>
                <code>direct_main</code>
              </div>
              <span>合入本地默认分支后直接预检并推送至远端默认分支</span>
            </button>
          </div>

          {gitChecking && !gitStatus && (
            <div className="git-upload-loading" role="status">
              <LoaderCircle size={15} className="animate-spin"/>
              <span>正在预检远端仓库与分支同步状态…</span>
            </div>
          )}

          {gitError && <p className="error-text" role="alert">{gitError}</p>}

          {activePr && (
            <div className="epic-pr-card" data-state={activePr.state} aria-label="已关联 Pull Request">
              <div className="epic-pr-card-head">
                <span className="epic-pr-badge" data-state={activePr.state}>
                  <GitPullRequest size={12}/>
                  <strong>PR #{activePr.number}</strong>
                  <span>{activePr.state === "MERGED" ? "已合并" : activePr.draft ? "草稿" : "进行中"}</span>
                </span>
                {activePr.headBranch && activePr.baseBranch && (
                  <span className="epic-pr-branches">
                    <code>{activePr.headBranch}</code> → <code>{activePr.baseBranch}</code>
                  </span>
                )}
              </div>
              {activePr.title && <div className="epic-pr-title">{activePr.title}</div>}
              <div className="epic-pr-actions">
                <a
                  className="ticket-git-pr-link"
                  href={activePr.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <GitPullRequest size={13}/>
                  <span>{prStatusLabel(activePr)}</span>
                  <ExternalLink size={11}/>
                </a>
                <button
                  type="button"
                  className="ticket-git-mini-btn"
                  onClick={() => copyText(activePr.url)}
                >
                  <Copy size={11}/>
                  复制链接
                </button>
              </div>
            </div>
          )}

          {gitStatus && (
            <>
              {strategyMeta && !activePr && (
                <div className="epic-remote-strategy">
                  <strong>{strategyMeta.title}</strong>
                  <span>{strategyMeta.body}</span>
                </div>
              )}

              <div className="git-upload-field-pair">
                <label>
                  目标远端
                  {gitStatus.remotes.length > 1 ? (
                    <select
                      aria-label="目标远端"
                      disabled={busy}
                      value={selectedRemote ?? ""}
                      onChange={e => {
                        setSelectedRemote(e.target.value);
                        void loadGitStatus({ remote: e.target.value, targetBranch: appliedTargetBranch });
                      }}
                    >
                      {gitStatus.remotes.map(r => (
                        <option key={r.name} value={r.name}>
                          {r.name}{r.url ? ` · ${r.url}` : ""}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <div className="git-upload-readonly-field">
                      {gitStatus.selectedRemote ? (
                        <>
                          <strong>{gitStatus.selectedRemote}</strong>
                          <span className="truncate">{gitStatus.remotes[0]?.url || "已配置"}</span>
                        </>
                      ) : (
                        <span className="danger">未配置远端 (remote)</span>
                      )}
                    </div>
                  )}
                </label>

                <label>
                  远端目标分支
                  <div className="git-upload-branch-input-row">
                    <input
                      aria-label="远端目标分支"
                      disabled={busy || gitStatus.strategy === "direct_main"}
                      value={targetBranchInput}
                      placeholder={gitStatus.suggestedBranch ?? gitStatus.targetBranch}
                      onChange={e => setTargetBranchInput(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          applyTargetBranch();
                        }
                      }}
                    />
                    {targetBranchUnapplied && (
                      <button type="button" className="secondary" disabled={busy} onClick={() => applyTargetBranch()}>
                        确认分支
                      </button>
                    )}
                  </div>
                </label>
              </div>

              {showPrEditor && (
                <div className="epic-pr-editor" aria-label="PR 标题与正文预览">
                  <div className="epic-pr-editor-head">
                    <strong>PR 标题与正文（Conventional Commits 规范）</strong>
                    {(prTitleDirty || prBodyDirty) && (
                      <button
                        type="button"
                        className="ticket-git-mini-btn"
                        disabled={busy}
                        onClick={() => {
                          setPrTitleDirty(false);
                          setPrBodyDirty(false);
                          setPrTitle(gitStatus.suggestedPrTitle ?? fallbackPrDraft.title);
                          setPrBody(gitStatus.suggestedPrBody ?? fallbackPrDraft.body);
                        }}
                      >
                        <RotateCcw size={11}/>
                        恢复默认
                      </button>
                    )}
                  </div>
                  <label className="epic-pr-field">
                    <span>PR 标题</span>
                    <input
                      aria-label="PR 标题"
                      disabled={busy}
                      maxLength={256}
                      value={prTitle}
                      onChange={e => {
                        setPrTitleDirty(true);
                        setPrTitle(e.target.value);
                      }}
                    />
                  </label>
                  {prTitleError && <p className="error-text" role="alert">{prTitleError}</p>}
                  <label className="epic-pr-field">
                    <span>PR 正文</span>
                    <textarea
                      aria-label="PR 正文"
                      rows={6}
                      disabled={busy}
                      value={prBody}
                      onChange={e => {
                        setPrBodyDirty(true);
                        setPrBody(e.target.value);
                      }}
                    />
                  </label>
                  {canAutoCreatePr && (
                    <label className="epic-pr-draft-toggle">
                      <input
                        type="checkbox"
                        aria-label="创建为草稿 PR"
                        checked={prDraft}
                        disabled={busy}
                        onChange={e => setPrDraft(e.target.checked)}
                      />
                      <span>创建为草稿 PR（Draft）</span>
                    </label>
                  )}
                  {gitStatus.prCheckError && (
                    <p className="epic-land-warning">
                      预检远端已有 PR 时未能连接 GitHub：{gitStatus.prCheckError}
                    </p>
                  )}
                </div>
              )}

              {gitStatus.needsRebase && (
                <div className="epic-land-check" data-status="ready">
                  <p>
                    远端默认分支已前进至 <code>{gitStatus.remoteDefaultCommit?.slice(0, 8)}</code>，推送前将在隔离工作树中安全变基。
                  </p>
                  {gitStatus.verifyCommands.length > 0 ? (
                    <ul className="epic-land-list">
                      {gitStatus.verifyCommands.map(cmd => <li key={cmd}><code>{cmd}</code></li>)}
                    </ul>
                  ) : (
                    <p className="epic-land-warning">未配置验收命令，将仅校验变基结果后推送。</p>
                  )}
                </div>
              )}

              {gitStatus.blockReason && (
                <div className="epic-land-check" data-status={gitStatus.conflictFiles.length ? "conflict" : "blocked"}>
                  <p>{gitStatus.blockReason}</p>
                  {gitStatus.conflictFiles.length > 0 && (
                    <ul className="epic-land-list">
                      {gitStatus.conflictFiles.map(path => <li key={path}><code>{path}</code></li>)}
                    </ul>
                  )}
                  {gitStatus.suggestedBranch && gitStatus.suggestedBranch !== gitStatus.targetBranch && (
                    <button
                      type="button"
                      className="epic-autorun-btn"
                      disabled={busy}
                      onClick={() => applyTargetBranch(gitStatus.suggestedBranch)}
                    >
                      改用建议分支 {gitStatus.suggestedBranch}
                    </button>
                  )}
                </div>
              )}
            </>
          )}

          {persistedDelivery && (
            <TicketGitDeliveryCard
              delivery={persistedDelivery}
              policyMode={currentPolicy.uploadMode}
              hidePrCta={Boolean(activePr)}
            />
          )}
        </section>
      )}
      {!landed && !pr && (
        <div className="epic-land-options">
          <div role="group" aria-label="合入方式">
            <label><input type="radio" name="mode" checked={selectedMode === "squash"} disabled={busy || Boolean(liveTrain)}
              onChange={() => setMode("squash")}/>Squash · 压缩为一个提交</label>
            <label><input type="radio" name="mode" checked={selectedMode === "merge"} disabled={busy || Boolean(liveTrain)}
              onChange={() => setMode("merge")}/>Merge · 保留提交历史</label>
          </div>
          <label><input type="checkbox" checked={cleanupWorktree} disabled={busy || Boolean(liveTrain)}
            onChange={e => setCleanup(e.target.checked)}/>合入后清理工作树及本地临时分支</label>
          <label className="epic-land-ai-option">
            <input
              type="checkbox"
              checked={autoResolveConflicts}
              disabled={busy || savingPolicy || Boolean(liveTrain)}
              onChange={e => void persistAutoResolve(e.target.checked)}
            />
            <span>
              遇冲突时启用 AI 自动变基解冲突
              <small>（进入串行合入列车，仅限 1 轮受控解冲突与编译校验门禁，失败自动无损回滚）</small>
            </span>
          </label>
        </div>
      )}
      <footer>
        <button type="button" className="secondary" disabled={(submitting && !liveTrain) || archiving} onClick={close}>
          {landed ? "关闭详情" : liveTrain ? "后台运行并关闭" : "取消"}
        </button>
        {landed && canArchive && (
          <button type="button" className={showRemotePanel ? "secondary" : "primary"} disabled={busy || archiving} onClick={() => void archive()}>
            {archiving ? <LoaderCircle size={13} className="animate-spin"/> : <Archive size={13}/>}
            {archiving ? "归档清理中…" : "一键归档清理工作树"}
          </button>
        )}
        {showRemotePanel ? (
          activePr ? (
            <>
              {activePr.state === "OPEN" && gitStatus?.canPush && gitStatus.ahead > 0 && (
                <button type="button" className="secondary" disabled={remoteDisabled} onClick={() => void submitRemotePush()}>
                  {submitting ? "推送中…" : "推送更新至 PR 分支"}
                </button>
              )}
              <a
                className="primary epic-pr-footer-link"
                href={activePr.url}
                target="_blank"
                rel="noopener noreferrer"
              >
                <GitPullRequest size={13}/>
                <span>查看 PR #{activePr.number}</span>
                <ExternalLink size={11}/>
              </a>
            </>
          ) : (
            <button type="button" className="primary" disabled={remoteDisabled} onClick={() => void submitRemotePush()}>
              {remoteButtonLabel}
            </button>
          )
        ) : !landed && (
          <button type="button" className="primary" disabled={disabled} onClick={() => void submit()}>
            {liveTrain
              ? TRAIN_PHASE_SHORT[liveTrain.phase]
              : submitting
                ? "处理中…"
                : canAutoResolveLand
                  ? "AI 解冲突并合入"
                  : advanced
                    ? "变基校验并合入"
                    : "确认合入"}
          </button>
        )}
      </footer>
    </div>
  </Modal>;
}
