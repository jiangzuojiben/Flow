import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import {
  AlertTriangle, CheckCircle2, Copy, ExternalLink, FileWarning, GitBranch, GitCommitHorizontal,
  GitPullRequest, LoaderCircle, RefreshCw, Save, ShieldAlert, Upload,
} from "lucide-react";
import type {
  GitUploadMode, ProjectGitDeliveryPolicy, TeamTicketRecord, TicketGitDeliveryRecord,
  TicketGitStatusSnapshot,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { assertSaved, copyText, flow, notice, openFile } from "../../workbench/actions";
import { useBuffers } from "../../workbench/desk";
import { Modal, relativeTime } from "../../workbench/ui";

export function formatGitPushTime(iso?: string): string {
  if (!iso) return "";
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso;
  return new Date(time).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function shortSha(sha: string): string {
  return sha && sha !== "UNBORN" ? sha.slice(0, 7) : sha || "无提交";
}

function classifyGitError(message: string): { title: string; hint: string } {
  if (/尚未配置\s*Git\s*远端|找不到指定的\s*Git\s*远端|远端\s*".+"\s*不存在|no configured push destination/i.test(message)) {
    return {
      title: "远端仓库未配置或不可用",
      hint: "请先在当前仓库配置 Git 远端（例如 git remote add origin <url>），或确认项目交付规范中的远端名称。",
    };
  }
  if (
    /authentication failed|permission denied|could not read username|publickey|access rights|repository not found|\b401\b|\b403\b|鉴权|权限/i.test(
      message
    )
  ) {
    return {
      title: "远端鉴权或权限失败",
      hint: "请检查本机 SSH 密钥、Git Credential Manager 登录状态或 Personal Access Token 写入权限后重试。",
    };
  }
  if (/非快进更新|non-fast-forward|fetch first|\[rejected\]|落后/i.test(message)) {
    return {
      title: "远端分支存在未同步的新提交",
      hint: "Flow 已禁用强制推送以保护远端历史。请先在终端拉取并合并/变基远端提交，再点击「重新预检」后重试。",
    };
  }
  if (/重新预检|状态已变化/i.test(message)) {
    return {
      title: "工作区状态已变化",
      hint: "预检后检测到本地工作区、暂存区或分支有新改动，请先点击「重新预检」同步最新状态。",
    };
  }
  return {
    title: "Git 上传失败",
    hint: "请根据下方详细错误信息排查仓库状态或网络连接后重试。",
  };
}

export function TicketGitDeliveryBadge({
  delivery,
  compact = false,
  onClick,
}: {
  delivery?: TicketGitDeliveryRecord;
  compact?: boolean;
  onClick?: (e: MouseEvent) => void;
}) {
  if (!delivery) return null;
  const sha = shortSha(delivery.commitSha);
  const rel = relativeTime(delivery.pushedAt);
  const fullTime = formatGitPushTime(delivery.pushedAt);
  const tooltip = [
    `已上传 Git · ${delivery.remote}/${delivery.branch}`,
    `提交：${delivery.commitSha}`,
    `时间：${fullTime}${rel ? `（${rel}前）` : ""}`,
    `操作人：${delivery.pushedBy}`,
    onClick ? "点击查看详情或再次上传更新" : "",
  ]
    .filter(Boolean)
    .join("\n");

  const content = (
    <>
      <CheckCircle2 size={11} />
      <span>已上传 Git</span>
      <code>{sha}</code>
      {!compact && rel && <span className="ticket-git-badge-time">· {rel}</span>}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        className={"ticket-git-badge is-clickable" + (compact ? " is-compact" : "")}
        title={tooltip}
        onClick={onClick}
      >
        {content}
      </button>
    );
  }

  return (
    <span className={"ticket-git-badge" + (compact ? " is-compact" : "")} title={tooltip}>
      {content}
    </span>
  );
}

export function TicketGitDeliveryCard({
  delivery,
  policyMode,
  hidePrCta = false,
}: {
  delivery: TicketGitDeliveryRecord;
  policyMode?: GitUploadMode;
  hidePrCta?: boolean;
}) {
  const sha = shortSha(delivery.commitSha);
  const rel = relativeTime(delivery.pushedAt);
  const fullTime = formatGitPushTime(delivery.pushedAt);

  return (
    <div className="ticket-git-receipt-card" aria-label="Git 上传回执">
      <div className="ticket-git-receipt-head">
        <span className="ticket-git-badge">
          <CheckCircle2 size={11} />
          <span>已上传 Git</span>
        </span>
        <span className="ticket-git-receipt-time" title={fullTime}>
          {rel ? `${rel}${rel === "现在" ? "" : "前"} · ` : ""}
          {fullTime}
        </span>
      </div>
      <div className="ticket-git-receipt-grid">
        <div className="ticket-git-receipt-row">
          <span className="ticket-git-receipt-key">提交短号</span>
          <code title={delivery.commitSha}>{sha}</code>
          <button
            type="button"
            className="ticket-git-mini-btn"
            title="复制完整提交 SHA"
            onClick={() => copyText(delivery.commitSha)}
          >
            <Copy size={11} />
            复制
          </button>
        </div>
        <div className="ticket-git-receipt-row">
          <span className="ticket-git-receipt-key">远端分支</span>
          <code className="truncate" title={`${delivery.remote}/${delivery.branch}`}>
            {delivery.remote}/{delivery.branch}
          </code>
          <button
            type="button"
            className="ticket-git-mini-btn"
            title="复制远端分支"
            onClick={() => copyText(`${delivery.remote}/${delivery.branch}`)}
          >
            <Copy size={11} />
            复制
          </button>
        </div>
        <div className="ticket-git-receipt-row">
          <span className="ticket-git-receipt-key">推送人</span>
          <span className="truncate">{delivery.pushedBy}</span>
        </div>
      </div>
      {delivery.compareUrl && !hidePrCta && (
        <div className="ticket-git-receipt-links">
          <a
            className="ticket-git-pr-link"
            href={delivery.compareUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            <GitPullRequest size={13} />
            <span>{policyMode === "branch_pr" ? "一键创建 PR / 对比" : "查看远端对比"}</span>
            <ExternalLink size={11} />
          </a>
          <button
            type="button"
            className="ticket-git-mini-btn"
            onClick={() => copyText(delivery.compareUrl!)}
          >
            <Copy size={11} />
            复制链接
          </button>
        </div>
      )}
    </div>
  );
}

type UploadPhase = "loading" | "ready" | "saving_policy" | "saving_drafts" | "pushing" | "success";

export function TicketGitUploadDialog({
  ticket,
  worktreeId,
  onClose,
}: {
  ticket: TeamTicketRecord;
  worktreeId?: string;
  onClose: () => void;
}) {
  const liveTicket =
    useFlowStore(s =>
      s.snapshot.teamTickets.find(t => t.projectId === ticket.projectId && t.id === ticket.id)
    ) ?? ticket;
  const project = useFlowStore(s => s.snapshot.projects.find(p => p.id === ticket.projectId));
  const bufferFiles = useBuffers(s => s.files);

  const effectiveWorktreeId = liveTicket.worktreeId ?? worktreeId;
  const [snapshot, setSnapshot] = useState<TicketGitStatusSnapshot | null>(null);
  const [phase, setPhase] = useState<UploadPhase>("loading");
  const [error, setError] = useState("");
  const [errorKind, setErrorKind] = useState<"preflight" | "push" | "policy" | null>(null);
  const [selectedRemote, setSelectedRemote] = useState<string | undefined>(undefined);
  const [targetBranchInput, setTargetBranchInput] = useState("");
  const [appliedTargetBranch, setAppliedTargetBranch] = useState<string | undefined>(undefined);
  const [commitMessage, setCommitMessage] = useState("");
  const [commitMessageDirty, setCommitMessageDirty] = useState(false);
  const [commitUncommitted, setCommitUncommitted] = useState(true);
  const [receipt, setReceipt] = useState<{
    delivery: TicketGitDeliveryRecord;
    committed: boolean;
    policyMode: GitUploadMode;
  } | null>(null);

  const seqRef = useRef(0);
  const commitDirtyRef = useRef(false);
  commitDirtyRef.current = commitMessageDirty;

  const activeWtId = snapshot?.worktreeId ?? effectiveWorktreeId;
  const unsavedDrafts = useMemo(() => {
    if (!activeWtId) return [];
    const prefix = activeWtId + ":";
    return Object.entries(bufferFiles)
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, file]) => ({ key, file }));
  }, [activeWtId, bufferFiles]);

  const loadStatus = useCallback(
    async (opts?: { remote?: string; targetBranch?: string; keepError?: boolean }) => {
      const seq = ++seqRef.current;
      if (!opts?.keepError) {
        setError("");
        setErrorKind(null);
        setPhase("loading");
      }
      try {
        const next = await flow().dispatchCommand({
          type: "ticket.git.status",
          projectId: liveTicket.projectId,
          ticketId: liveTicket.id,
          ...(effectiveWorktreeId ? { worktreeId: effectiveWorktreeId } : {}),
          ...(opts?.remote ? { remote: opts.remote } : {}),
          ...(opts?.targetBranch ? { targetBranch: opts.targetBranch } : {}),
        });
        if (seq !== seqRef.current) return;
        setSnapshot(next);
        setSelectedRemote(next.selectedRemote);
        setTargetBranchInput(next.targetBranch);
        setAppliedTargetBranch(next.targetBranch);
        if (!commitDirtyRef.current) {
          setCommitMessage(next.defaultCommitMessage ?? `[${liveTicket.id}] ${liveTicket.title}`);
        }
        setPhase("ready");
      } catch (err) {
        if (seq !== seqRef.current) return;
        flow().clearError();
        if (!opts?.keepError) {
          setError(err instanceof Error ? err.message : String(err));
          setErrorKind("preflight");
        }
        setPhase("ready");
      }
    },
    [effectiveWorktreeId, liveTicket.id, liveTicket.projectId, liveTicket.title]
  );

  useEffect(() => {
    void loadStatus();
    return () => {
      seqRef.current++;
    };
  }, [loadStatus]);

  const isBusy = phase === "loading" || phase === "saving_policy" || phase === "saving_drafts" || phase === "pushing";
  const close = () => {
    if (phase === "pushing" || phase === "saving_drafts" || phase === "saving_policy") return;
    onClose();
  };

  const currentPolicy: ProjectGitDeliveryPolicy = snapshot?.policy ??
    project?.gitDeliveryPolicy ?? { uploadMode: "branch_pr" };

  const switchPolicyMode = async (nextMode: GitUploadMode) => {
    if (isBusy || currentPolicy.uploadMode === nextMode) return;
    setPhase("saving_policy");
    setError("");
    setErrorKind(null);
    try {
      const nextPolicy: ProjectGitDeliveryPolicy = {
        uploadMode: nextMode,
        ...(currentPolicy.remoteName ? { remoteName: currentPolicy.remoteName } : {}),
        ...(currentPolicy.branchPrefix ? { branchPrefix: currentPolicy.branchPrefix } : {}),
      };
      await flow().dispatchCommand({
        type: "project.update",
        projectId: liveTicket.projectId,
        gitDeliveryPolicy: nextPolicy,
      });
      await loadStatus({
        remote: selectedRemote,
        targetBranch: appliedTargetBranch,
      });
      notice(
        nextMode === "direct_main"
          ? "已切换项目交付规范为「直推默认分支 (direct_main)」"
          : "已切换项目交付规范为「特性分支提 PR (branch_pr)」"
      );
    } catch (err) {
      flow().clearError();
      setError(err instanceof Error ? err.message : String(err));
      setErrorKind("policy");
      setPhase("ready");
    }
  };

  const saveAllDraftsAndRefresh = async () => {
    if (!activeWtId || !unsavedDrafts.length || isBusy) return;
    setPhase("saving_drafts");
    setError("");
    setErrorKind(null);
    try {
      for (const { key, file } of unsavedDrafts) {
        const result = await flow().dispatchCommand({
          type: "files.save",
          worktreeId: activeWtId,
          file,
        });
        const latest = useBuffers.getState().files[key];
        useBuffers.getState().setFile(
          key,
          latest && latest !== file ? { ...latest, version: result.file.version } : undefined
        );
      }
      notice(`已保存 ${unsavedDrafts.length} 个编辑器草稿`);
      await loadStatus({ remote: selectedRemote, targetBranch: appliedTargetBranch });
    } catch (err) {
      flow().clearError();
      setError(err instanceof Error ? err.message : String(err));
      setErrorKind("preflight");
      setPhase("ready");
    }
  };

  const applyTargetBranch = (branchValue?: string) => {
    const clean = (branchValue ?? targetBranchInput).trim();
    if (!clean || isBusy) return;
    setTargetBranchInput(clean);
    void loadStatus({ remote: selectedRemote, targetBranch: clean });
  };

  const handleRemoteChange = (nextRemote: string) => {
    setSelectedRemote(nextRemote);
    void loadStatus({ remote: nextRemote, targetBranch: appliedTargetBranch });
  };

  const targetBranchUnapplied = Boolean(
    snapshot && targetBranchInput.trim() && targetBranchInput.trim() !== snapshot.targetBranch
  );
  const pushingToDefaultBranch = Boolean(snapshot && snapshot.targetBranch === snapshot.defaultBranch);
  const needsCommitMessage = Boolean(snapshot?.hasUncommittedChanges && commitUncommitted);
  const uncommittedBlocked = Boolean(snapshot?.hasUncommittedChanges && !commitUncommitted);

  const canSubmitPush = Boolean(
    snapshot &&
      snapshot.canPush &&
      snapshot.selectedRemote &&
      !isBusy &&
      unsavedDrafts.length === 0 &&
      !targetBranchUnapplied &&
      !uncommittedBlocked &&
      (!needsCommitMessage || commitMessage.trim().length > 0)
  );

  const handlePush = async () => {
    if (!snapshot || !canSubmitPush) return;
    setError("");
    setErrorKind(null);
    try {
      assertSaved([snapshot.worktreeId]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setErrorKind("push");
      return;
    }

    setPhase("pushing");
    try {
      const res = await flow().dispatchCommand({
        type: "ticket.git.push",
        projectId: liveTicket.projectId,
        ticketId: liveTicket.id,
        worktreeId: snapshot.worktreeId,
        revision: snapshot.revision,
        remote: snapshot.selectedRemote,
        targetBranch: snapshot.targetBranch,
        ...(snapshot.hasUncommittedChanges
          ? {
              commitMessage: commitMessage.trim(),
              commitUncommitted,
            }
          : {}),
      });
      setReceipt({
        delivery: res.delivery,
        committed: res.committed,
        policyMode: snapshot.policy.uploadMode,
      });
      setPhase("success");
      void flow().refreshDiff(snapshot.worktreeId);
      notice(`${liveTicket.id} 已上传至 ${res.delivery.remote}/${res.delivery.branch} · ${shortSha(res.delivery.commitSha)}`);
    } catch (err) {
      flow().clearError();
      setError(err instanceof Error ? err.message : String(err));
      setErrorKind("push");
      setPhase("loading");
      // Re-inspect silently so if local commit happened before push failed, revision & uncommitted list stay fresh for retry.
      await loadStatus({
        remote: snapshot.selectedRemote,
        targetBranch: snapshot.targetBranch,
        keepError: true,
      });
    }
  };

  const errorMeta = error ? classifyGitError(error) : null;

  return (
    <Modal title={`上传 Git · ${liveTicket.id}`} width={640} close={close}>
      <div className="form-body git-upload-dialog">
        <div className="git-upload-ticket-head">
          <span className="ticket-priority" data-priority={liveTicket.priority}>
            {liveTicket.priority}
          </span>
          <code>{liveTicket.id}</code>
          <strong className="truncate" title={liveTicket.title}>
            {liveTicket.title}
          </strong>
          <span className="spacer" />
          {phase !== "success" && (
            <button
              type="button"
              className="secondary git-upload-refresh-btn"
              disabled={isBusy}
              onClick={() => void loadStatus({ remote: selectedRemote, targetBranch: appliedTargetBranch })}
            >
              <RefreshCw size={12} className={phase === "loading" ? "animate-spin" : ""} />
              刷新预检
            </button>
          )}
        </div>

        {/* Success Receipt View */}
        {phase === "success" && receipt ? (
          <div className="git-upload-success" role="status">
            <div className="git-upload-success-banner">
              <CheckCircle2 size={20} />
              <div>
                <strong>已成功上传至 Git</strong>
                <p>
                  {receipt.committed
                    ? "已自动暂存、提交未提交改动并推送至远端分支。"
                    : "已将当前分支的本地提交推送至远端分支。"}
                </p>
              </div>
            </div>

            <div className="git-upload-receipt-box">
              <div className="git-upload-receipt-item">
                <span className="git-upload-receipt-label">提交短号</span>
                <code title={receipt.delivery.commitSha}>{shortSha(receipt.delivery.commitSha)}</code>
                <span className="git-upload-receipt-full truncate">{receipt.delivery.commitSha}</span>
                <button
                  type="button"
                  className="secondary git-upload-copy-btn"
                  onClick={() => copyText(receipt.delivery.commitSha)}
                >
                  <Copy size={12} />
                  复制 SHA
                </button>
              </div>

              <div className="git-upload-receipt-item">
                <span className="git-upload-receipt-label">远端分支</span>
                <code>
                  {receipt.delivery.remote}/{receipt.delivery.branch}
                </code>
                <span className="spacer" />
                <button
                  type="button"
                  className="secondary git-upload-copy-btn"
                  onClick={() => copyText(`${receipt.delivery.remote}/${receipt.delivery.branch}`)}
                >
                  <Copy size={12} />
                  复制分支
                </button>
              </div>

              <div className="git-upload-receipt-item">
                <span className="git-upload-receipt-label">推送回执</span>
                <span>
                  {formatGitPushTime(receipt.delivery.pushedAt)} · {receipt.delivery.pushedBy}
                </span>
              </div>
            </div>

            {receipt.delivery.compareUrl ? (
              receipt.policyMode === "branch_pr" ? (
                <div className="git-upload-pr-callout">
                  <div className="git-upload-pr-callout-copy">
                    <strong>
                      <GitPullRequest size={14} />
                      下一步：一键创建 Pull Request
                    </strong>
                    <p>
                      当前项目采用「特性分支提 PR」交付规范，可直接打开对比页面创建 PR 合并到默认主分支。
                    </p>
                  </div>
                  <div className="git-upload-pr-callout-actions">
                    <a
                      className="primary git-upload-pr-primary"
                      href={receipt.delivery.compareUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <GitPullRequest size={14} />
                      一键创建 PR
                      <ExternalLink size={12} />
                    </a>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => copyText(receipt.delivery.compareUrl!)}
                    >
                      <Copy size={12} />
                      复制对比链接
                    </button>
                  </div>
                </div>
              ) : (
                <div className="git-upload-compare-row">
                  <a
                    className="secondary git-upload-pr-link"
                    href={receipt.delivery.compareUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <ExternalLink size={13} />
                    打开远端对比链接
                  </a>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => copyText(receipt.delivery.compareUrl!)}
                  >
                    <Copy size={12} />
                    复制对比链接
                  </button>
                </div>
              )
            ) : (
              receipt.policyMode === "branch_pr" && (
                <div className="git-upload-info-note">
                  分支 <code>{receipt.delivery.branch}</code> 已推送至 <code>{receipt.delivery.remote}</code>
                  （当前远端地址暂不支持自动拼接 Web 对比链接，请前往代码托管平台手动发起 PR）。
                </div>
              )
            )}

            <footer>
              <button type="button" className="primary" onClick={onClose}>
                完成
              </button>
            </footer>
          </div>
        ) : (
          <>
            {/* Project-level Git Delivery Policy Switcher */}
            <section className="git-upload-policy" aria-label="项目交付规范">
              <div className="git-upload-section-head">
                <span>项目交付规范{project ? ` · ${project.name}` : ""}</span>
                {currentPolicy.branchPrefix && (
                  <small>要求分支前缀：{currentPolicy.branchPrefix}</small>
                )}
              </div>
              <div className="git-upload-policy-grid" role="radiogroup" aria-label="选择项目级 Git 交付规范">
                <button
                  type="button"
                  role="radio"
                  aria-checked={currentPolicy.uploadMode === "branch_pr"}
                  className={
                    "git-upload-policy-card" +
                    (currentPolicy.uploadMode === "branch_pr" ? " is-active" : "")
                  }
                  disabled={isBusy}
                  onClick={() => void switchPolicyMode("branch_pr")}
                >
                  <div className="git-upload-policy-title">
                    <GitPullRequest size={14} />
                    <strong>特性分支提 PR</strong>
                    <code>branch_pr</code>
                  </div>
                  <span>禁止直接推默认主分支，推送特性分支后突出展示一键创建 PR 入口</span>
                </button>

                <button
                  type="button"
                  role="radio"
                  aria-checked={currentPolicy.uploadMode === "direct_main"}
                  className={
                    "git-upload-policy-card" +
                    (currentPolicy.uploadMode === "direct_main" ? " is-active" : "")
                  }
                  disabled={isBusy}
                  onClick={() => void switchPolicyMode("direct_main")}
                >
                  <div className="git-upload-policy-title">
                    <GitBranch size={14} />
                    <strong>直推默认分支</strong>
                    <code>direct_main</code>
                  </div>
                  <span>允许直接推送到默认主分支，推送主干前仍会给出明确风险提醒</span>
                </button>
              </div>
            </section>

            {/* Unsaved Editor Drafts Warning */}
            {unsavedDrafts.length > 0 && (
              <div className="git-upload-alert is-warning" role="alert">
                <FileWarning size={16} />
                <div className="git-upload-alert-body">
                  <strong>检测到 {unsavedDrafts.length} 个未保存的编辑器草稿</strong>
                  <p>为避免遗漏最新修改，上传 Git 前请先保存或关闭以下编辑器草稿：</p>
                  <div className="git-upload-draft-chips">
                    {unsavedDrafts.map(({ key, file }) => (
                      <button
                        key={key}
                        type="button"
                        className="git-upload-draft-chip"
                        title={`打开 ${file.path}`}
                        onClick={() => activeWtId && openFile(activeWtId, file.path)}
                      >
                        <code>{file.path}</code>
                      </button>
                    ))}
                  </div>
                  <div className="git-upload-alert-actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={isBusy}
                      onClick={() => void saveAllDraftsAndRefresh()}
                    >
                      <Save size={13} />
                      {phase === "saving_drafts" ? "保存中…" : "全部保存并刷新预检"}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Loading Preflight */}
            {phase === "loading" && !snapshot && (
              <div className="git-upload-loading" role="status">
                <LoaderCircle size={18} className="animate-spin" />
                <span>正在预检远端仓库、分支领先提交数与工作区改动…</span>
              </div>
            )}

            {/* Preflight Summary */}
            {snapshot && (
              <>
                <section className="git-upload-summary">
                  <div className="git-upload-field-pair">
                    <label>
                      目标远端
                      {snapshot.remotes.length > 1 ? (
                        <select
                          aria-label="目标远端"
                          disabled={isBusy}
                          value={selectedRemote ?? ""}
                          onChange={e => handleRemoteChange(e.target.value)}
                        >
                          {snapshot.remotes.map(r => (
                            <option key={r.name} value={r.name}>
                              {r.name}
                              {r.url ? ` · ${r.url}` : ""}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <div className="git-upload-readonly-field">
                          {snapshot.selectedRemote ? (
                            <>
                              <strong>{snapshot.selectedRemote}</strong>
                              <span className="truncate" title={snapshot.remotes[0]?.url}>
                                {snapshot.remotes.find(r => r.name === snapshot.selectedRemote)?.url || "已配置"}
                              </span>
                            </>
                          ) : (
                            <span className="danger">未配置远端 (remote)</span>
                          )}
                        </div>
                      )}
                    </label>

                    <label>
                      目标分支（当前本地：{snapshot.branch}）
                      <div className="git-upload-branch-input-row">
                        <input
                          aria-label="目标分支"
                          disabled={isBusy}
                          value={targetBranchInput}
                          placeholder={snapshot.suggestedBranch ?? snapshot.branch}
                          onChange={e => setTargetBranchInput(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              applyTargetBranch();
                            }
                          }}
                        />
                        {targetBranchUnapplied && (
                          <button
                            type="button"
                            className="secondary"
                            disabled={isBusy}
                            onClick={() => applyTargetBranch()}
                          >
                            确认分支
                          </button>
                        )}
                        {!targetBranchUnapplied && snapshot.targetBranch !== snapshot.branch && (
                          <button
                            type="button"
                            className="secondary"
                            disabled={isBusy}
                            title={`恢复推送到当前本地分支 ${snapshot.branch}`}
                            onClick={() => applyTargetBranch(snapshot.branch)}
                          >
                            恢复 {snapshot.branch}
                          </button>
                        )}
                      </div>
                    </label>
                  </div>

                  <div className="git-upload-metrics">
                    <span className="git-upload-metric" title={`HEAD: ${snapshot.headCommit}`}>
                      <GitCommitHorizontal size={12} />
                      HEAD <code>{shortSha(snapshot.headCommit)}</code>
                    </span>
                    <span className="git-upload-metric is-ahead">
                      领先远端 <strong>{snapshot.ahead}</strong> 个提交
                      {snapshot.hasUncommittedChanges && commitUncommitted ? "（+1 待提交）" : ""}
                    </span>
                    {snapshot.behind > 0 && (
                      <span className="git-upload-metric is-behind">
                        落后远端 <strong>{snapshot.behind}</strong> 个提交
                      </span>
                    )}
                    <span className="git-upload-metric">
                      {snapshot.remoteBranchExists ? "更新已有远端分支" : "新建远端分支"}
                    </span>
                    <span className="git-upload-metric">
                      默认主分支 <code>{snapshot.defaultBranch}</code>
                    </span>
                  </div>

                  {snapshot.latestDelivery && (
                    <div className="git-upload-prev-delivery">
                      <CheckCircle2 size={13} />
                      <span>
                        上次已上传 <code>{shortSha(snapshot.latestDelivery.commitSha)}</code> 至{" "}
                        <code>
                          {snapshot.latestDelivery.remote}/{snapshot.latestDelivery.branch}
                        </code>{" "}
                        （{formatGitPushTime(snapshot.latestDelivery.pushedAt)}）
                        {snapshot.upToDateWithDelivery
                          ? " · 与当前本地提交一致"
                          : " · 检测到新的本地改动/提交，可再次上传更新"}
                      </span>
                    </div>
                  )}
                </section>

                {/* Default Main Branch Warning or Block */}
                {pushingToDefaultBranch && snapshot.policy.uploadMode === "direct_main" && (
                  <div className="git-upload-alert is-warning" role="alert">
                    <AlertTriangle size={16} />
                    <div className="git-upload-alert-body">
                      <strong>即将直接推送到默认主分支 {snapshot.defaultBranch}</strong>
                      <p>
                        当前项目交付规范为直推默认分支（direct_main）。请确认本单改动已通过对比验收且可直接进入主干。
                      </p>
                    </div>
                  </div>
                )}

                {snapshot.blockReason && (
                  <div className="git-upload-alert is-danger" role="alert">
                    <ShieldAlert size={16} />
                    <div className="git-upload-alert-body">
                      <strong>当前无法推送</strong>
                      <p>{snapshot.blockReason}</p>
                      {snapshot.policy.uploadMode === "branch_pr" &&
                        snapshot.suggestedBranch &&
                        snapshot.suggestedBranch !== snapshot.targetBranch && (
                          <div className="git-upload-alert-actions">
                            <button
                              type="button"
                              className="primary"
                              disabled={isBusy}
                              onClick={() => applyTargetBranch(snapshot.suggestedBranch)}
                            >
                              <GitBranch size={13} />
                              改推特性分支 {snapshot.suggestedBranch}
                            </button>
                          </div>
                        )}
                    </div>
                  </div>
                )}

                {snapshot.behind > 0 && !snapshot.blockReason && (
                  <div className="git-upload-alert is-warning" role="status">
                    <AlertTriangle size={16} />
                    <div className="git-upload-alert-body">
                      <strong>本地分支落后远端 {snapshot.behind} 个提交</strong>
                      <p>
                        Flow 禁用强制推送，直接推送大概率因非快进更新被拒。建议先在终端同步远端提交后再推送。
                      </p>
                    </div>
                  </div>
                )}

                {/* Uncommitted Files Preview + Commit Message */}
                <section className="git-upload-changes">
                  <div className="git-upload-section-head">
                    <span>
                      未提交改动预览{" "}
                      {snapshot.hasUncommittedChanges
                        ? `(${snapshot.uncommittedFiles.length} 个文件)`
                        : "（工作区干净）"}
                    </span>
                    {snapshot.hasUncommittedChanges && (
                      <label className="git-upload-commit-check">
                        <input
                          type="checkbox"
                          checked={commitUncommitted}
                          disabled={isBusy}
                          onChange={e => setCommitUncommitted(e.target.checked)}
                        />
                        <span>推送前自动暂存并提交</span>
                      </label>
                    )}
                  </div>

                  {snapshot.hasUncommittedChanges ? (
                    <>
                      <div className="git-upload-file-list" aria-label="未提交文件列表">
                        {snapshot.uncommittedFiles.map(file => (
                          <div key={file.path} className="git-upload-file-row">
                            <code
                              className={
                                "git-upload-file-status" +
                                (file.status === "D" ? " is-del" : file.status === "A" || file.status === "?" ? " is-add" : "")
                              }
                            >
                              {file.status}
                            </code>
                            <span className="truncate" title={file.path}>
                              {file.path}
                            </span>
                            <small>
                              {file.staged && file.unstaged
                                ? "已暂存 + 工作区"
                                : file.staged
                                  ? "已暂存"
                                  : "未暂存"}
                            </small>
                          </div>
                        ))}
                      </div>

                      {commitUncommitted ? (
                        <label>
                          提交说明
                          <textarea
                            data-autofocus
                            aria-label="提交说明"
                            rows={3}
                            maxLength={4000}
                            disabled={isBusy}
                            value={commitMessage}
                            placeholder={`[${liveTicket.id}] ${liveTicket.title}`}
                            onChange={e => {
                              setCommitMessage(e.target.value);
                              setCommitMessageDirty(true);
                            }}
                          />
                        </label>
                      ) : (
                        <p className="git-upload-info-note">
                          当前存在未提交改动；请勾选「推送前自动暂存并提交」，或先在工作区手动提交后再上传。
                        </p>
                      )}
                    </>
                  ) : (
                    <div className="git-upload-clean-box">
                      <CheckCircle2 size={14} />
                      <span>工作区干净，没有未提交改动，将直接推送现有本地提交。</span>
                    </div>
                  )}
                </section>
              </>
            )}

            {/* Error Banner with Retry */}
            {error && errorMeta && (
              <div className="git-upload-alert is-danger" role="alert">
                <AlertTriangle size={16} />
                <div className="git-upload-alert-body">
                  <strong>{errorMeta.title}</strong>
                  <p className="git-upload-error-detail">{error}</p>
                  <small>{errorMeta.hint}</small>
                  <div className="git-upload-alert-actions">
                    <button
                      type="button"
                      className="secondary"
                      disabled={isBusy}
                      onClick={() => void loadStatus({ remote: selectedRemote, targetBranch: appliedTargetBranch })}
                    >
                      <RefreshCw size={12} />
                      重新预检
                    </button>
                    {errorKind === "push" && snapshot?.canPush && snapshot.selectedRemote && (
                      <button
                        type="button"
                        className="primary"
                        disabled={!canSubmitPush}
                        onClick={() => void handlePush()}
                      >
                        <Upload size={12} />
                        重试推送
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            <footer>
              <span className="modal-sub">
                {phase === "pushing"
                  ? snapshot?.hasUncommittedChanges && commitUncommitted
                    ? `正在提交并推送至 ${snapshot.selectedRemote}/${snapshot.targetBranch}…`
                    : `正在推送至 ${snapshot?.selectedRemote}/${snapshot?.targetBranch}…`
                  : "始终采用非强制推送（安全保护远端提交历史）"}
              </span>
              <span className="spacer" />
              <button type="button" className="secondary" disabled={isBusy && phase !== "loading"} onClick={close}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={!canSubmitPush}
                onClick={() => void handlePush()}
              >
                {phase === "pushing" ? (
                  <>
                    <LoaderCircle size={14} className="animate-spin" />
                    推送中…
                  </>
                ) : (
                  <>
                    <Upload size={14} />
                    {snapshot?.hasUncommittedChanges && commitUncommitted
                      ? pushingToDefaultBranch
                        ? `提交并直推 ${snapshot.targetBranch}`
                        : "提交并推送"
                      : pushingToDefaultBranch
                        ? `确认直推 ${snapshot?.targetBranch}`
                        : snapshot?.latestDelivery
                          ? "再次推送"
                          : "确认推送"}
                  </>
                )}
              </button>
            </footer>
          </>
        )}
      </div>
    </Modal>
  );
}
