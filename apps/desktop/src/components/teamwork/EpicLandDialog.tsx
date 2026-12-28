import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, GitBranch, GitMerge, GitPullRequest, LoaderCircle, MessageSquare, RefreshCw } from "lucide-react";
import { chooseAgent } from "@flow/shared";
import type {
  EpicAutoRunRecord, EpicDeliveryState, EpicLandPolicy, TeamTicketRecord, TicketEpicRecord, WorktreeDiffSnapshot,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { desk, flow, notice, openChat, report } from "../../workbench/actions";
import { agentPreferences } from "../../workbench/desk";
import { Modal } from "../../workbench/ui";

type DeliveryProps = {
  epic: TicketEpicRecord;
  siblings: TeamTicketRecord[];
  autoRun?: EpicAutoRunRecord;
  syncing: boolean;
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

function statusText(state: EpicDeliveryState, pr: boolean) {
  if (state.status === "ready" && pr) return "待创建 PR";
  if (state.status === "landed") {
    return `已合入 ${state.landedCommit?.slice(0, 8) ?? ""}${state.cleanupError ? " · 清理未完成" : ""}`;
  }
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

export function EpicDeliveryControls({ epic, siblings, autoRun, syncing }: DeliveryProps) {
  const { projectId, id: epicId } = epic;
  const prefKey = `flow.epicPrOnly:${projectId}:${epicId}:${epic.createdAt}`;
  const [prOnly, setPrOnly] = useState(() => loadPrOnly(prefKey));
  const [delivery, setDelivery] = useState(autoRun?.delivery);
  const [summary, setSummary] = useState<Summary>();
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(true);
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const allDone = siblings.every(t => t.status === "done");
  const running = autoRun?.status === "running";
  const showStatus = siblings.every(t => t.status === "done" || t.status === "in_review") ||
    !!autoRun?.delivery || autoRun?.status === "completed";
  const worktrees = siblings.map(t => t.worktreeId).join(",");
  const defaultBranch = useFlowStore(s => s.snapshot.projects.find(p => p.id === projectId)?.defaultBranch);
  const nonDefaultBase = defaultBranch && delivery?.baseBranch && delivery.baseBranch !== defaultBranch;
  const landed = autoRun?.delivery?.landedCommit;
  const previousLand = useRef(landed);

  useEffect(() => {
    if (landed && previousLand.current !== landed && autoRun?.delivery?.status === "landed") {
      setDelivery(autoRun.delivery);
      notifyLanded(autoRun.delivery);
    }
    previousLand.current = landed;
  }, [landed, autoRun?.delivery]);

  useEffect(() => {
    if (syncing) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function inspect() {
      setChecking(true);
      setError("");
      setSummary(undefined);
      try {
        const { delivery: next } = await flow().dispatchCommand({ type: "ticket.epic.delivery.inspect", projectId, epicId });
        if (signal.aborted) return;
        setDelivery(next);
        if (showStatus && next.worktreeId && (next.status === "ready" || next.status === "conflict" || next.status === "base_dirty")) {
          const changes = await readSummary(next, signal);
          if (!signal.aborted) setSummary(changes);
        }
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal.aborted) setChecking(false);
      }
    }
    void inspect();
    return () => controller.abort();
  }, [projectId, epicId, worktrees, allDone, showStatus, autoRun?.status, landed, syncing, revision]);

  const strategy = delivery?.policy.autoLand ? "auto" : prOnly ? "pr" : "manual";
  const pr = strategy === "pr";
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

  const refresh = () => {
    setChecking(true);
    setRevision(n => n + 1);
  };
  const showDialog = () => {
    setOpen(true);
    refresh();
  };
  const ready = delivery?.status === "ready";
  const action = pr ? "创建 PR" : nonDefaultBase ? "合入基准分支" : "合入主分支";
  const status = nonDefaultBase && delivery?.status === "base_dirty" ? "基准分支有未提交改动" :
    delivery ? statusText(delivery, pr) : "代码预检中…";
  return <div className="epic-delivery" role="group" aria-label={`${epicId} 代码交付`}>
    {(showStatus || error) && (
      <button type="button" className="epic-delivery-chip" data-status={error ? "blocked" : delivery?.status}
        title={error || delivery?.cleanupError || delivery?.reason || [status, delivery?.branch, delivery?.landedCommit].filter(Boolean).join(" · ")}
        disabled={saving} onClick={showDialog}>
        {checking ? <LoaderCircle className="animate-spin" size={12}/> :
          delivery?.status === "landed" ? <CheckCircle2 size={12}/> : <GitBranch size={12}/>}
        {error && (!delivery || ready) ? "预检失败 · 重试" : status}
        {ready && <span className="truncate">{delivery.branch}</span>}
        {ready && summary && <span>{summary.changedFiles.length} 个文件</span>}
        {error && delivery && !ready && <AlertTriangle size={12}/>}
      </button>
    )}
    <select className="epic-delivery-policy" aria-label={`${epicId} 落地策略`} value={delivery ? strategy : ""}
      disabled={busy || !delivery || open}
      title="本机策略 · 安全自动合入在连跑结束且校验通过后执行，手动交付需先完成子单验收"
      onChange={e => report(changeStrategy(e.target.value))}>
      {!delivery && <option value="">{checking ? "读取策略…" : "策略不可用"}</option>}
      <option value="manual">验收后一键合入</option>
      <option value="auto">安全自动合入</option>
      <option value="pr">仅创建 PR</option>
    </select>
    {allDone && ready && (
      <button type="button" className="epic-autorun-btn is-start" disabled={busy || running} onClick={showDialog}>
        {pr ? <GitPullRequest size={12}/> : <GitMerge size={12}/>}{action}
      </button>
    )}
    {open && <EpicLandDialog epic={epic} siblings={siblings} delivery={delivery} summary={summary} action={action} status={status}
      pr={pr} checking={busy} error={error} canSubmit={allDone && !running} refresh={refresh}
      close={() => setOpen(false)} onResult={next => {
        setDelivery(next);
        setSummary(undefined);
        if (next.status === "landed") {
          setOpen(false);
          notifyLanded(next, summary);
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

// Let GitHub CLI select the push remote interactively. Never interpolate ticket text into the shell.
async function startPr(state: EpicDeliveryState) {
  const { baseBranch, worktreeId } = state;
  if (!worktreeId || !baseBranch || !/^[\p{L}\p{N}_][\p{L}\p{N}_./-]*$/u.test(baseBranch)) {
    throw new Error("无法安全传入目标分支名称，请在隔离工作树中手动创建 PR。");
  }
  const { terminal } = await flow().dispatchCommand({
    type: "terminal.create", worktreeId, title: `${state.epicId} · 创建 PR`,
    command: `gh pr create --base ${baseBranch} --fill`,
  });
  flow().selectWorktree(worktreeId);
  desk().open(worktreeId, { kind: "terminal", id: terminal.id });
  notice("已启动 GitHub CLI，请在终端确认推送并查看 PR 创建结果。");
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
  epic, siblings, delivery, summary, action, status, pr, checking, error, canSubmit, refresh, close, onResult,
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
  refresh: () => void;
  close: () => void;
  onResult: (delivery: EpicDeliveryState) => void;
}) {
  const [mode, setMode] = useState<EpicLandPolicy["mode"]>();
  const [cleanup, setCleanup] = useState<boolean>();
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState("");
  const selectedMode = mode ?? delivery?.policy.mode ?? "squash";
  const cleanupWorktree = cleanup ?? delivery?.policy.cleanupWorktree ?? false;
  const ready = delivery?.status === "ready";
  const landed = delivery?.status === "landed";
  const advanced = !pr && ready && summary && summary.baseCommit !== delivery.baseCommit;
  const commands = [...new Set([...siblings.map(t => t.verifyCommand?.trim()), delivery?.policy.verifyCommand?.trim()].filter(Boolean))];
  const busy = checking || submitting;
  const checkText = error ? "预检失败" : ready ? "预检通过" : status;
  const disabled = busy || !canSubmit || !ready || !summary || !!error || !!failure || (pr && delivery.hasUncommittedChanges);
  const submit = async () => {
    if (disabled || !delivery) return;
    setSubmitting(true);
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
      if (latest.status !== "ready" || latest.worktreeId !== delivery.worktreeId || latest.branch !== delivery.branch ||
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
      if (pr) {
        await startPr(latest);
        close();
      } else {
        const result = await flow().dispatchCommand({ type: "ticket.epic.land", ...target, mode: selectedMode, cleanupWorktree });
        onResult(result.delivery);
      }
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return <Modal title={landed ? "代码交付详情" : action} width={590}
    close={() => { if (!submitting) close(); }}>
    <div className="form-body epic-land">
      <div>
        <strong>{epic.id} · {epic.title}</strong>
        {delivery?.branch && <div className="epic-land-branches">
          <GitBranch size={13}/><code>{delivery.branch}</code> → <code>{delivery.baseBranch}</code>
        </div>}
      </div>
      <section className="epic-land-check" data-status={delivery?.status} aria-live="polite">
        <h3>
          {checking ? "正在预检…" : checkText}
          <button type="button" className="epic-autorun-btn" disabled={busy}
            onClick={() => { setFailure(""); refresh(); }}>
            <RefreshCw size={12} className={checking ? "animate-spin" : ""}/>重新预检
          </button>
        </h3>
        {!checking && delivery && <>
          {delivery.reason && <p>{delivery.reason}</p>}
          {delivery.conflictFiles.length > 0 && <ul className="epic-land-list">
            {delivery.conflictFiles.map(path => <li key={path}><code>{path}</code></li>)}
          </ul>}
          {delivery.status === "conflict" && delivery.baseCommit && delivery.worktreeId &&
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
            }}><MessageSquare size={13}/>在隔离工作树中让智能体解冲突</button>}
          {advanced && <>
            <p>基准已前进至 <code>{delivery.baseCommit?.slice(0, 8)}</code>。合入前会在隔离工作树中按需变基并重新校验。</p>
            {commands.length ? <ul className="epic-land-list">
              {commands.map(cmd => <li key={cmd}><code>{cmd}</code></li>)}
            </ul> : <p className="epic-land-warning">未配置验收命令，将仅检查 Git 状态和变基结果。</p>}
          </>}
          {landed && <p>{delivery.landedCommit} · {delivery.cleanupError || (delivery.cleanedUp ? "工作树已清理" : "工作树已保留")}</p>}
          {!landed && !canSubmit && <p>请等待连跑结束并完成全部子单验收。</p>}
          {ready && delivery.hasUncommittedChanges && <p className="epic-land-warning">
            {pr ? "隔离工作树有未提交改动，请先提交再创建 PR。" : "隔离工作树有未提交改动，合入时会一并提交，包括新增文件。"}
          </p>}
        </>}
        {(error || failure) && <p className="error-text" role="alert">{error || failure}</p>}
      </section>
      {!checking && delivery?.worktreeId && !landed &&
        <CommitList state={delivery} summary={summary} siblings={siblings}/>}
      {!checking && summary && !landed && <ChangeSummary summary={summary}/>}
      {!landed && (pr ?
        <p>将在隔离工作树中使用 GitHub CLI 推送分支并创建 PR。请先安装并登录 gh，按终端提示确认远端。保留本地工作树。</p> :
        <div className="epic-land-options">
          <div role="group" aria-label="合入方式">
            <label><input type="radio" name="mode" checked={selectedMode === "squash"} disabled={busy}
              onChange={() => setMode("squash")}/>Squash · 压缩为一个提交</label>
            <label><input type="radio" name="mode" checked={selectedMode === "merge"} disabled={busy}
              onChange={() => setMode("merge")}/>Merge · 保留提交历史</label>
          </div>
          <label><input type="checkbox" checked={cleanupWorktree} disabled={busy}
            onChange={e => setCleanup(e.target.checked)}/>合入后清理工作树及本地临时分支</label>
        </div>
      )}
      <footer>
        <button type="button" className="secondary" disabled={submitting} onClick={close}>{landed ? "关闭详情" : "取消"}</button>
        {!landed && <button type="button" className="primary" disabled={disabled} onClick={() => void submit()}>
          {submitting ? "处理中…" : pr ? "推送并创建 PR" : advanced ? "变基校验并合入" : "确认合入"}
        </button>}
      </footer>
    </div>
  </Modal>;
}
