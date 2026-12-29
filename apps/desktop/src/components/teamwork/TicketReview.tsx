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
import { isAssignedTo } from "./TeamHubDialog";
import { resolveTicketReviewer, TicketKindBadge } from "./ticketShared";

export const useTicketReview = create<{
  target?: { wtId: string; ticketId: string };
  uiTarget?: { projectId: string; ticketId: string; create: boolean };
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
  const finish = async (status: "done" | "in_progress") => {
    setBusy(true);
    try {
      await setTicketStatus(ticket, status);
      close();
      notice(ticket.id + (status === "done" ? " 已结单" : " 已打回修改"));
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
        <button disabled={busy} className="secondary" onClick={() => report(finish("in_progress"))}>打回修改</button>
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
  </section>;
}
