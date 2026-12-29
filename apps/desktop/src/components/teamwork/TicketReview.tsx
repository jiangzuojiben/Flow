import { useEffect, useRef, useState } from "react";
import { GalleryHorizontal, GitMerge, Play, Plus, RefreshCw, RotateCcw, UserCheck } from "lucide-react";
import { create } from "zustand";
import type { TeamTicketRecord, TicketStatus, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { flow, notice, openDiff, openIntegration, report } from "../../workbench/actions";
import {
  findProjectPreview, previewRestoreTargetLabel, previewSourceInfo, refreshMainPreview,
  resolveTicketPreviewWorktree, startMainPreview, stopMainPreview,
} from "../../workbench/mainPreview";
import { worktreeName } from "../../workbench/tabs";
import { Modal } from "../../workbench/ui";
import { isAssignedTo } from "./TeamHubDialog";
import { resolveTicketReviewer, TicketKindBadge } from "./ticketShared";

export const DEFAULT_REJECT_REASON = "验收打回修改";
export const REJECT_COMMENT_LIMIT = 4000;
const QUICK_REJECT_REASONS = [
  "验收项未完全满足",
  "缺少边界处理或回归测试",
  "UI 细节与预期不符",
  "验收命令未通过",
] as const;

export const useTicketReview = create<{
  target?: { wtId: string; ticketId: string };
  uiTarget?: { projectId: string; ticketId?: string; itemId?: string; create: boolean };
}>(() => ({}));

export function TicketUiReviews({ ticket, disabled }: { ticket: TeamTicketRecord; disabled?: boolean }) {
  const { projectId, id: ticketId, uiVerify } = ticket;
  const count = useFlowStore(s => s.snapshot.uiReviewItems?.filter(
    item => item.projectId === projectId && item.ticketId === ticketId
  ).length ?? 0);
  const connected = useFlowStore(s => s.connected);
  if (!count && (!uiVerify || uiVerify.mode === "none")) return null;
  function open(create: boolean) {
    useTicketReview.setState({ uiTarget: { projectId, ticketId, create } });
    flow().setActiveNav("teamwork");
  }
  return <div className="ticket-row" role="group" aria-label="关联 UI 评审">
    <button type="button" className="secondary" disabled={disabled || !count} onClick={() => open(false)}
      title={count ? "查看本单的 UI 评审项" : "暂无关联评审项"}>
      <GalleryHorizontal size={14}/>UI 评审 ({count})
    </button>
    <button type="button" className="secondary" disabled={disabled || !connected} onClick={() => open(true)}>
      <Plus size={14}/>新建 UI 评审
    </button>
  </div>;
}

export function setTicketStatus(ticket: TeamTicketRecord, status: TicketStatus) {
  return flow().dispatchCommand({
    type: "ticket.update", projectId: ticket.projectId, ticketId: ticket.id, status, expectedStatus: ticket.status,
  });
}

export async function rejectTicketWithReason(ticket: TeamTicketRecord, rawReason: string) {
  const trimmed = rawReason.trim();
  if (Array.from(trimmed).length > REJECT_COMMENT_LIMIT) {
    throw new Error(`打回原因请控制在 ${REJECT_COMMENT_LIMIT} 字以内`);
  }
  const body = trimmed || DEFAULT_REJECT_REASON;
  await setTicketStatus(ticket, "in_progress");
  await flow().dispatchCommand({
    type: "ticket.comment.add",
    projectId: ticket.projectId,
    ticketId: ticket.id,
    kind: "reject",
    body,
  });
  return body;
}

export function RejectTicketDialog({
  ticket,
  close,
  onRejected,
}: {
  ticket: TeamTicketRecord;
  close: () => void;
  onRejected?: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const charLen = Array.from(reason.trim()).length;
  const overLimit = charLen > REJECT_COMMENT_LIMIT;

  const confirm = async () => {
    if (busy || overLimit) return;
    setBusy(true);
    setError("");
    try {
      const recorded = await rejectTicketWithReason(ticket, reason);
      notice(`${ticket.id} 已打回修改并写入评论流`);
      onRejected?.(recorded);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      flow().clearError();
    } finally {
      setBusy(false);
    }
  };

  return <Modal title={`打回修改 · ${ticket.id}`} width={460} close={() => { if (!busy) close(); }}>
    <form className="form-body reject-dialog-form" onSubmit={e => { e.preventDefault(); void confirm(); }}>
      <p className="reject-dialog-desc">
        将 <code>{ticket.id}</code>「{ticket.title}」切回「开发中」
        {ticket.assignee ? `（负责人：${ticket.assignee}）` : ""}，并自动在评论区写入带打回标记的记录。
      </p>
      <div className="reject-quick-chips" role="group" aria-label="快捷打回原因">
        {QUICK_REJECT_REASONS.map(chip => (
          <button
            key={chip}
            type="button"
            className="reject-quick-chip"
            disabled={busy}
            onClick={() => setReason(prev => prev.trim() ? `${prev.trim()}；${chip}` : chip)}
          >
            + {chip}
          </button>
        ))}
      </div>
      <label>
        <span className="reject-field-head">
          <span>打回原因（可留空快捷确认）</span>
          {charLen > 0 && (
            <small className={overLimit ? "is-over-limit" : undefined}>
              {charLen}/{REJECT_COMMENT_LIMIT}
            </small>
          )}
        </span>
        <textarea
          data-autofocus
          aria-label="打回原因"
          rows={3}
          value={reason}
          disabled={busy}
          placeholder={`填写需要修改的问题点，留空直接确认将记录「${DEFAULT_REJECT_REASON}」（Ctrl+Enter 快捷确认）`}
          onChange={e => setReason(e.target.value)}
          onKeyDown={e => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void confirm();
            }
          }}
        />
      </label>
      {error && <span role="alert" className="error-text">{error}</span>}
      <footer>
        <button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className="primary reject-confirm-btn" disabled={busy || overLimit}>
          <RotateCcw size={13}/>{busy ? "打回中…" : "确认打回"}
        </button>
      </footer>
    </form>
  </Modal>;
}

export function TicketChecks({ ticket, onRemove }: { ticket: TeamTicketRecord; onRemove?: (id: string) => void }) {
  const [pending, setPending] = useState<{ id: string; checked: boolean }>();
  const toggle = async (id: string, checked: boolean) => {
    const toggleAcceptance = { id, checked };
    setPending(toggleAcceptance);
    try {
      await flow().dispatchCommand({
        type: "ticket.update", projectId: ticket.projectId, ticketId: ticket.id, toggleAcceptance,
      });
    } finally { setPending(undefined); }
  };
  return <div className="ticket-checks">
    {ticket.acceptance.map(i => <div key={i.id} className="ticket-check-item">
      <label>
        <input type="checkbox" checked={pending?.id === i.id ? pending.checked : i.checked}
          disabled={!!pending} onChange={() => report(toggle(i.id, !i.checked))}/>
        <span>{i.text}</span>
      </label>
      {onRemove && <button type="button" className="ticket-check-remove" title="删除此验收项"
        aria-label={`删除验收项 ${i.text}`} onClick={() => onRemove(i.id)}>×</button>}
    </div>)}
  </div>;
}

export function TicketReview({ wt }: { wt: WorktreeRecord }) {
  const target = useTicketReview(s => s.target);
  const snap = useFlowStore(s => s.snapshot);
  const ticket = target?.wtId === wt.id ? snap.teamTickets.find(t =>
    t.projectId === wt.projectId && t.id === target.ticketId) : undefined;
  const missingWt = useFlowStore(s => s.activeDiff?.worktreeId === wt.id && s.activeDiff.headCommit === "MISSING");
  const wrongBranch = Boolean(ticket?.branch && ticket.branch !== wt.branch && ticket.uiVerify?.mode !== "split_preview");
  const firstChange = useFlowStore(s => ticket && !missingWt && !wrongBranch && !s.diffLoading && s.activeDiff?.worktreeId === wt.id
    ? s.activeDiff.changedFiles[0]?.path : undefined);
  const opened = useRef<typeof target>(undefined);
  const [busy, setBusy] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  useEffect(() => {
    setRejecting(false);
  }, [ticket?.projectId, ticket?.id]);
  useEffect(() => {
    if (!ticket || ticket.uiVerify?.mode === "split_preview" || !firstChange || opened.current === target) return;
    opened.current = target;
    openDiff(wt.id, firstChange);
  }, [ticket, target, firstChange, wt.id]);
  if (!ticket) return null;
  const epic = snap.ticketEpics.find(e => e.projectId === ticket.projectId && e.id === ticket.epicId);
  const reviewer = resolveTicketReviewer(ticket, epic);
  const isMyReview = isAssignedTo(reviewer, snap.teamHub.self);
  const reviewerTitle = reviewer
    ? (ticket.reviewer?.trim() ? `当前验收人：${reviewer}` : `当前验收人：${reviewer}（默认回退提单人/开单人）`)
    : "当前未指定验收人";
  const previewWt = resolveTicketPreviewWorktree(ticket, snap, wt);
  const activePreview = previewWt ? findProjectPreview(snap, previewWt.projectId) : undefined;
  const isPreviewingThis = Boolean(previewWt && activePreview?.sourceWorktreeId === previewWt.id);
  const isPreviewingOther = Boolean(previewWt && activePreview && activePreview.sourceWorktreeId !== previewWt.id);
  const otherSource = isPreviewingOther && activePreview ? previewSourceInfo(snap, activePreview) : undefined;
  const close = () => useTicketReview.setState({ target: undefined });
  const finish = async (status: "done") => {
    setBusy(true);
    try {
      await setTicketStatus(ticket, status);
      close();
      notice(ticket.id + " 已结单");
    } finally { setBusy(false); }
  };
  const runPreview = async (fn: () => Promise<unknown>) => {
    if (previewBusy) return;
    setPreviewBusy(true);
    try { await fn(); }
    finally { setPreviewBusy(false); }
  };
  return <section aria-label="单子对比验收栏" className="ticket-review native-inset">
    <div className="ticket-row">
      <TicketKindBadge kind={ticket.kind} compact/>
      <span className="ticket-priority" data-priority={ticket.priority}>{ticket.priority}</span>
      <code>{ticket.id}</code>
      <strong>{ticket.title}</strong>
      <span className="ticket-review-reviewer" data-mine={isMyReview} title={reviewerTitle}>
        <UserCheck size={12}/>
        <span>验收人：{reviewer || "未指定"}{isMyReview ? "（我）" : ""}</span>
      </span>
      <span className="spacer"/>
      {previewWt && (
        isPreviewingThis && activePreview ? <>
          <span className="main-preview-inline-pill" title={`快照：${activePreview.snapshotCommit}`}>
            主工程试玩中 · {activePreview.snapshotCommit.slice(0, 7)}
          </span>
          <button
            type="button"
            disabled={busy || previewBusy || missingWt}
            className="secondary main-preview-action-btn"
            onClick={() => report(runPreview(() => refreshMainPreview(previewWt.projectId)))}
          >
            <RefreshCw size={13} className={previewBusy ? "animate-spin" : ""}/>刷新试玩
          </button>
          <button
            type="button"
            disabled={busy || previewBusy}
            className="secondary main-preview-stop-btn"
            onClick={() => report(runPreview(() => stopMainPreview(previewWt.projectId)))}
          >
            <RotateCcw size={13}/>结束试玩 · 还原 {previewRestoreTargetLabel(activePreview)}
          </button>
        </> : (
          <button
            type="button"
            disabled={busy || previewBusy || missingWt}
            className="secondary main-preview-action-btn"
            title={
              isPreviewingOther && otherSource
                ? `当前主工程正在试玩「${otherSource.label}」，点击直接切换试玩本单工作树`
                : `将隔离工作树「${worktreeName(previewWt)}」快照检出到主工程试玩`
            }
            onClick={() => report(runPreview(() => startMainPreview(previewWt)))}
          >
            <Play size={13}/>{isPreviewingOther ? "在主工程试玩（切换）" : "在主工程试玩"}
          </button>
        )
      )}
      {ticket.status !== "done" && <>
        <button disabled={busy || missingWt || wrongBranch} className="primary" onClick={() => report(finish("done"))}>对比通过 · 结单</button>
        <button disabled={busy} className="secondary" onClick={() => setRejecting(true)}>打回修改</button>
      </>}
      {!wt.isMainCheckout && !wrongBranch && !missingWt && <button className="secondary" disabled={busy}
        onClick={() => openIntegration(wt)}><GitMerge size={14}/>评审与合并</button>}
      <button className="secondary" onClick={close}>收起</button>
    </div>
    <TicketUiReviews ticket={ticket} disabled={busy}/>
    {(missingWt || wrongBranch) && <p className="danger" role="alert">
      {missingWt ? "当前工作树目录不存在，无法通过验收" : `当前分支 ${wt.branch} 与单子分支 ${ticket.branch} 不一致，无法通过验收`}
    </p>}
    {ticket.uiVerify?.baselineNote && <p>{ticket.uiVerify.baselineNote}</p>}
    <TicketChecks ticket={ticket}/>
    {rejecting && (
      <RejectTicketDialog
        ticket={ticket}
        close={() => setRejecting(false)}
        onRejected={() => close()}
      />
    )}
  </section>;
}
