import { useEffect, useMemo, useState } from "react";
import {
  CheckSquare, Code2, Eye, GalleryHorizontal, GitMerge, MessageSquareReply, Plus, RotateCcw, Send, Upload, UserCheck,
} from "lucide-react";
import { create } from "zustand";
import type {
  TeamTicketRecord, TicketStatus, TicketVerificationRecord, UiReviewItemRecord, WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { desk, flow, notice, openChat, openIntegration, report } from "../../workbench/actions";
import { blankPrompt, useBuffers } from "../../workbench/desk";
import { Modal } from "../../workbench/ui";
import { isAssignedTo } from "./TeamHubDialog";
import { TicketGitDeliveryBadge, TicketGitUploadDialog } from "./TicketGitUploadDialog";
import {
  CodeAcceptanceStage, TicketChecks, UnitAcceptanceStage, VisualAcceptanceStage,
} from "./TicketReviewStages";
import { resolveTicketReviewer, TicketKindBadge } from "./ticketShared";
import { findTicketVerification, TICKET_VERIFY_STATUS_LABELS } from "./ticketVerify";

export { TicketChecks };

export type TicketReviewStage = "visual" | "tests" | "code";

export function resolveDefaultTicketReviewStage(params: {
  ticket: Pick<TeamTicketRecord, "uiVerify" | "verifyCommand">;
  linkedReviewCount: number;
  projectVisualVerifyCommand?: string;
}): TicketReviewStage {
  const { ticket, linkedReviewCount, projectVisualVerifyCommand } = params;
  if (linkedReviewCount > 0) return "visual";
  if (projectVisualVerifyCommand?.trim()) return "visual";
  if (ticket.uiVerify?.mode === "split_preview") return "visual";
  if (ticket.verifyCommand?.trim()) return "tests";
  return "visual";
}

export const DEFAULT_REJECT_REASON = "验收打回修改";
export const REJECT_COMMENT_LIMIT = 4000;
const QUICK_REJECT_REASONS = [
  "验收项未完全满足",
  "缺少边界处理或回归测试",
  "UI 细节与预期不符",
  "验收命令未通过",
] as const;

const TICKET_STATUS_LABELS: Record<TicketStatus, string> = {
  open: "待认领",
  in_progress: "开发中",
  in_review: "待验收",
  done: "已完成",
};

export const useTicketReview = create<{
  target?: { wtId: string; ticketId: string; stage?: TicketReviewStage };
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
  if (ticket.status !== "in_progress") {
    await setTicketStatus(ticket, "in_progress");
  }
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
  initialReason = "",
  close,
  onRejected,
}: {
  ticket: TeamTicketRecord;
  initialReason?: string;
  close: () => void;
  onRejected?: (reason: string) => void;
}) {
  const [reason, setReason] = useState(initialReason);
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

export function formatTicketReviewFeedback(params: {
  ticket: TeamTicketRecord;
  note: string;
  stage: TicketReviewStage;
  reviewItem?: UiReviewItemRecord;
  verification?: TicketVerificationRecord;
}): string {
  const { ticket, note, stage, reviewItem, verification } = params;
  const lines = [`[${ticket.id}] ${ticket.title} — 验收修改意见`];
  if (stage === "visual" && reviewItem) {
    lines.push(
      `关联视觉评审：${reviewItem.title}（${
        reviewItem.kind === "gallery" ? `多图画廊 ${reviewItem.frames.length} 帧` : "Before/After 对比"
      }）`
    );
  } else if (stage === "tests" && verification && verification.status !== "passed") {
    lines.push(`单元验证状态：${TICKET_VERIFY_STATUS_LABELS[verification.status]} · ${verification.command}`);
    if (verification.summary) lines.push(`验证摘要：${verification.summary}`);
  }
  lines.push("", note.trim());
  return lines.join("\n");
}

export function sendFeedbackToTicketChat(
  wt: WorktreeRecord,
  ticket: TeamTicketRecord,
  feedbackText: string
): string {
  const snap = flow().snapshot;
  const linkedSession = ticket.sessionId
    ? snap.agentSessions.find(s => s.worktreeId === wt.id && s.id === ticket.sessionId)
    : undefined;

  let targetChatId: string;
  if (linkedSession) {
    openChat(wt.id, linkedSession.id);
    targetChatId = linkedSession.id;
  } else {
    flow().selectWorktree(wt.id);
    const layout = desk().layouts[wt.id];
    const existingChatTab = layout?.groups
      .flatMap(g => g.tabs)
      .find(t => t.kind === "session" || t.kind === "draft");
    if (existingChatTab) {
      desk().open(wt.id, existingChatTab);
      targetChatId = existingChatTab.id;
    } else {
      const draft = desk().createDraft(snap);
      desk().open(wt.id, draft);
      targetChatId = draft.id;
    }
  }

  const buffers = useBuffers.getState();
  const existing = buffers.prompts[targetChatId];
  const nextText = existing?.text.trim()
    ? `${existing.text.trimEnd()}\n\n${feedbackText}`
    : feedbackText;
  buffers.setPrompt(targetChatId, {
    ...(existing ?? blankPrompt),
    text: nextText,
  });

  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(".panes .composer :is(textarea, .cm-content)")?.focus();
    });
  }
  return targetChatId;
}

export function TicketReview({ wt }: { wt: WorktreeRecord }) {
  const target = useTicketReview(s => s.target);
  const snap = useFlowStore(s => s.snapshot);
  const activeDiff = useFlowStore(s => s.activeDiff?.worktreeId === wt.id ? s.activeDiff : null);
  const ticket = target?.wtId === wt.id ? snap.teamTickets.find(t =>
    t.projectId === wt.projectId && t.id === target.ticketId) : undefined;
  const missingWt = Boolean(activeDiff && activeDiff.headCommit === "MISSING");
  const wrongBranch = Boolean(ticket?.branch && ticket.branch !== wt.branch && ticket.uiVerify?.mode !== "split_preview");

  const linkedReviews = useMemo(
    () => ticket
      ? (snap.uiReviewItems ?? []).filter(item => item.projectId === ticket.projectId && item.ticketId === ticket.id)
      : [],
    [snap.uiReviewItems, ticket]
  );
  const project = snap.projects.find(p => p.id === wt.projectId);
  const defaultStage: TicketReviewStage = ticket
    ? resolveDefaultTicketReviewStage({
        ticket,
        linkedReviewCount: linkedReviews.length,
        projectVisualVerifyCommand: project?.visualVerifyCommand,
      })
    : "visual";

  const [stage, setStage] = useState<TicketReviewStage>(() => target?.stage ?? defaultStage);
  const [selectedReviewId, setSelectedReviewId] = useState<string>();
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);

  useEffect(() => {
    setRejecting(false);
    setUploadOpen(false);
  }, [ticket?.projectId, ticket?.id, target?.wtId, target?.ticketId]);

  // Reset to smart default stage whenever switching target ticket/worktree.
  useEffect(() => {
    setStage(target?.stage ?? defaultStage);
    setSelectedReviewId(undefined);
    setFeedback("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, ticket?.projectId, ticket?.id]);

  const activeReview = useMemo(
    () => linkedReviews.find(item => item.id === selectedReviewId) ?? linkedReviews[0],
    [linkedReviews, selectedReviewId]
  );

  const verification = ticket ? findTicketVerification(snap, ticket.projectId, ticket.id) : undefined;

  if (!ticket) return null;

  const canUploadGit = ticket.status === "done" && Boolean(project?.isGitRepo);
  const epic = snap.ticketEpics.find(e => e.projectId === ticket.projectId && e.id === ticket.epicId);
  const reviewer = resolveTicketReviewer(ticket, epic);
  const isMyReview = isAssignedTo(reviewer, snap.teamHub.self);
  const reviewerTitle = reviewer
    ? (ticket.reviewer?.trim() ? `当前验收人：${reviewer}` : `当前验收人：${reviewer}（默认回退提单人/开单人）`)
    : "当前未指定验收人";

  const checkedCount = ticket.acceptance.filter(item => item.checked).length;
  const changedFileCount = activeDiff?.changedFiles.length ?? 0;

  const close = () => {
    setUploadOpen(false);
    useTicketReview.setState({ target: undefined });
  };

  const openUiReviewHub = () => {
    useTicketReview.setState({ uiTarget: { projectId: ticket.projectId, ticketId: ticket.id, create: false } });
    flow().setActiveNav("teamwork");
  };

  const finish = async (status: "done") => {
    setBusy(true);
    try {
      await setTicketStatus(ticket, status);
      if (project?.isGitRepo) {
        notice(`${ticket.id} 已结单，可点击「上传 Git」推送改动`);
      } else {
        close();
        notice(ticket.id + " 已结单");
      }
    } finally {
      setBusy(false);
    }
  };

  const sendFeedbackOnly = () => {
    const trimmed = feedback.trim();
    if (!trimmed) return;
    const message = formatTicketReviewFeedback({
      ticket,
      note: trimmed,
      stage,
      reviewItem: activeReview,
      verification,
    });
    sendFeedbackToTicketChat(wt, ticket, message);
    setFeedback("");
    notice("已将评审意见带入左侧对话输入框");
  };

  const rejectWithFeedback = async () => {
    const trimmed = feedback.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const message = formatTicketReviewFeedback({
        ticket,
        note: trimmed,
        stage,
        reviewItem: activeReview,
        verification,
      });
      sendFeedbackToTicketChat(wt, ticket, message);
      if (stage === "visual" && activeReview) {
        await flow().dispatchCommand({
          type: "uiReview.decide",
          projectId: ticket.projectId,
          itemId: activeReview.id,
          decision: "changes_requested",
          note: trimmed,
        });
      }
      await rejectTicketWithReason(ticket, trimmed);
      setFeedback("");
      notice(`已将评审意见带入左侧对话，并将 ${ticket.id} 打回修改`);
    } finally {
      setBusy(false);
    }
  };

  return <section aria-label="单子对比验收栏" className="ticket-review native-inset">
    <header className="tr-header">
      <div className="tr-header-title">
        <TicketKindBadge kind={ticket.kind} compact/>
        <span className="ticket-priority" data-priority={ticket.priority}>{ticket.priority}</span>
        <code className="tr-ticket-id">{ticket.id}</code>
        <strong className="tr-ticket-title truncate" title={ticket.title}>{ticket.title}</strong>
        <span className="ticket-status" data-status={ticket.status}>{TICKET_STATUS_LABELS[ticket.status]}</span>
        {ticket.gitDelivery && (
          <TicketGitDeliveryBadge
            delivery={ticket.gitDelivery}
            onClick={canUploadGit ? () => setUploadOpen(true) : undefined}
          />
        )}
        <span className="ticket-review-reviewer" data-mine={isMyReview} title={reviewerTitle}>
          <UserCheck size={12}/>
          <span>验收人：{reviewer || "未指定"}{isMyReview ? "（我）" : ""}</span>
        </span>
      </div>
      <div className="tr-header-actions">
        {ticket.status !== "done" && <>
          <button type="button" disabled={busy || missingWt || wrongBranch} className="primary" onClick={() => report(finish("done"))}>
            对比通过 · 结单
          </button>
          <button type="button" disabled={busy} className="secondary" onClick={() => setRejecting(true)}>
            打回修改
          </button>
        </>}
        {canUploadGit && (
          <button
            type="button"
            disabled={busy || missingWt || wrongBranch}
            className={ticket.gitDelivery ? "secondary" : "primary"}
            onClick={() => setUploadOpen(true)}
          >
            <Upload size={13}/>{ticket.gitDelivery ? "再次上传 Git" : "上传 Git"}
          </button>
        )}
        {!wt.isMainCheckout && !wrongBranch && !missingWt && (
          <button type="button" className="secondary" disabled={busy} onClick={() => openIntegration(wt)}>
            <GitMerge size={13}/>评审与合并
          </button>
        )}
        <button type="button" className="secondary" onClick={close}>收起</button>
      </div>
    </header>

    {canUploadGit && !ticket.gitDelivery && !missingWt && !wrongBranch && (
      <div className="ticket-review-upload-guide" role="status">
        <span>已通过对比验收结单 · 可一键点击「上传 Git」预检未提交改动、确认交付规范并推送到远端。</span>
      </div>
    )}

    {(missingWt || wrongBranch) && (
      <p className="danger tr-alert" role="alert">
        {missingWt ? "当前工作树目录不存在，无法通过验收" : `当前分支 ${wt.branch} 与单子分支 ${ticket.branch} 不一致，无法通过验收`}
      </p>
    )}

    <nav className="tr-stage-tabs" role="tablist" aria-label="对比验收阶段">
      <button
        type="button"
        role="tab"
        id="tr-tab-visual"
        aria-selected={stage === "visual"}
        aria-controls="tr-panel-visual"
        className="tr-stage-tab"
        onClick={() => setStage("visual")}
      >
        <Eye size={13}/>
        <span>① 视觉验收</span>
        {linkedReviews.length > 0 && <span className="tr-tab-badge">{linkedReviews.length}</span>}
      </button>

      <button
        type="button"
        role="tab"
        id="tr-tab-tests"
        aria-selected={stage === "tests"}
        aria-controls="tr-panel-tests"
        className="tr-stage-tab"
        onClick={() => setStage("tests")}
      >
        <CheckSquare size={13}/>
        <span>② 单元用例验收</span>
        <span className="tr-tab-badge">
          {checkedCount}/{ticket.acceptance.length}
        </span>
        {verification && (
          <span className="tr-tab-status" data-status={verification.status}>
            {TICKET_VERIFY_STATUS_LABELS[verification.status]}
          </span>
        )}
      </button>

      <button
        type="button"
        role="tab"
        id="tr-tab-code"
        aria-selected={stage === "code"}
        aria-controls="tr-panel-code"
        className="tr-stage-tab"
        onClick={() => setStage("code")}
      >
        <Code2 size={13}/>
        <span>③ 代码验收</span>
        {changedFileCount > 0 && <span className="tr-tab-badge">{changedFileCount}</span>}
      </button>
    </nav>

    <div
      className="tr-stage-body"
      role="tabpanel"
      id={`tr-panel-${stage}`}
      aria-labelledby={`tr-tab-${stage}`}
    >
      {stage === "visual" && (
        <VisualAcceptanceStage
          wt={wt}
          ticket={ticket}
          linkedReviews={linkedReviews}
          activeReview={activeReview}
          onSelectReview={setSelectedReviewId}
          onOpenUiReviewHub={openUiReviewHub}
          busy={busy}
          missingWt={missingWt}
          feedback={feedback}
        />
      )}
      {stage === "tests" && (
        <UnitAcceptanceStage
          wt={wt}
          ticket={ticket}
          missingWt={missingWt}
          onUseFailureNote={note => setFeedback(prev => prev.trim() ? `${prev.trim()}\n${note}` : note)}
        />
      )}
      {stage === "code" && <CodeAcceptanceStage wt={wt}/>}
    </div>

    <footer className="tr-feedback-bar" aria-label="验收评审意见栏">
      <input
        type="text"
        aria-label="验收评审意见"
        className="tr-feedback-input"
        value={feedback}
        disabled={busy}
        placeholder="输入视觉或验收修改意见，一键带入左侧对话打回迭代…"
        onChange={e => setFeedback(e.target.value)}
        onKeyDown={e => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && feedback.trim()) {
            e.preventDefault();
            report(rejectWithFeedback());
          }
        }}
      />
      <button
        type="button"
        className="secondary"
        disabled={busy || !feedback.trim()}
        title="仅将意见填入左侧对话输入框，不改变单子状态"
        onClick={sendFeedbackOnly}
      >
        <Send size={12}/>带入左侧对话
      </button>
      <button
        type="button"
        className="secondary tr-reject-btn"
        disabled={busy || !feedback.trim()}
        title="将意见填入左侧对话并打回本单继续迭代修改"
        onClick={() => report(rejectWithFeedback())}
      >
        <MessageSquareReply size={13}/>带意见打回迭代
      </button>
    </footer>

    {rejecting && (
      <RejectTicketDialog
        ticket={ticket}
        initialReason={feedback}
        close={() => setRejecting(false)}
        onRejected={() => close()}
      />
    )}
    {uploadOpen && canUploadGit && (
      <TicketGitUploadDialog
        ticket={ticket}
        worktreeId={ticket.worktreeId ?? (!wrongBranch ? wt.id : undefined)}
        onClose={() => setUploadOpen(false)}
      />
    )}
  </section>;
}
