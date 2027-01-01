import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, AtSign, Check, Columns2, Copy, ExternalLink, Eye, GitBranch, Layers, Link2, LoaderCircle, MessageSquare, PencilLine,
  Plus, RotateCcw, Send, Trash2, Upload, UserCheck, X,
} from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  TeamHubStatus, TeamTicketRecord, TicketEpicRecord, TicketKind, TicketPriority, TicketStatus, WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { copyText, flow, notice, report, show } from "../../workbench/actions";
import { worktreeName } from "../../workbench/tabs";
import { IconButton, relativeTime } from "../../workbench/ui";
import { isAssignedTo } from "./TeamHubDialog";
import {
  extractClipboardFiles, TicketFiles, useTicketAttachmentUploader,
} from "./TicketAttachments";
import { TicketGitDeliveryBadge, TicketGitDeliveryCard, TicketGitUploadDialog } from "./TicketGitUploadDialog";
import { RejectTicketDialog, setTicketStatus, TicketChecks, TicketUiReviews } from "./TicketReview";
import {
  enterTicket, findLocalDemoForTicket, InlineAssigneeCell, InlineReviewerCell, parseTagsInput, PRIORITIES, ProjectBadge,
  resolveLinkedDemoInfo, resolveTicketKind, resolveTicketReporter, resolveTicketReviewer, startTicket, STATUS_LABELS,
  TICKET_KIND_KEYS, TICKET_KIND_LABELS, TicketAgentField, TicketKindBadge,
} from "./ticketShared";

const DESCRIPTION_LIMIT = 8000;
const COMMENT_LIMIT = 4000;
const USE_CASE_LIMIT = 200;
const MAX_TAGS = 20;
const TAG_LIMIT = 32;
export const DRAWER_AUTOSAVE_DEBOUNCE_MS = 800;

type AutoSaveState =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "saving" }
  | { status: "saved" }
  | { status: "error"; message: string };

interface DraftSnapshot {
  key: string;
  projectId: string;
  ticketId: string;
  title: string;
  bodyText: string;
  verifyCommand: string;
}

interface SyncedBaseline {
  key: string;
  title: string;
  body: string;
  verifyCommand: string;
  useCase: string;
}

function buildAutoSavePlan(draft: DraftSnapshot, baseline: SyncedBaseline) {
  const cleanTitle = draft.title.trim();
  const cleanBody = draft.bodyText.trim();
  const cleanVerify = draft.verifyCommand.trim();
  const titleDirty = cleanTitle !== baseline.title;
  const bodyDirty = cleanBody !== baseline.body.trim();
  const verifyDirty = cleanVerify !== baseline.verifyCommand;
  if (!titleDirty && !bodyDirty && !verifyDirty) return null;

  if (!cleanTitle) {
    return { ok: false as const, error: "标题不能为空" };
  }
  if (Array.from(cleanBody).length > DESCRIPTION_LIMIT) {
    return { ok: false as const, error: `正文描述请控制在 ${DESCRIPTION_LIMIT} 字以内` };
  }

  const nextUseCase = bodyDirty ? deriveUseCaseSummary(cleanBody, cleanTitle) : baseline.useCase;
  const nextBody = bodyDirty ? cleanBody : baseline.body;
  return {
    ok: true as const,
    payload: {
      type: "ticket.update" as const,
      projectId: draft.projectId,
      ticketId: draft.ticketId,
      title: cleanTitle,
      ...(bodyDirty ? { description: cleanBody, useCase: nextUseCase } : {}),
      verifyCommand: cleanVerify,
    },
    normalized: {
      title: cleanTitle,
      body: nextBody,
      verifyCommand: cleanVerify,
      useCase: nextUseCase,
    },
  };
}

const WORKFLOW_STEPS: readonly { key: TicketStatus; label: string }[] = [
  { key: "open", label: "待认领" },
  { key: "in_progress", label: "开发中" },
  { key: "in_review", label: "待验收" },
  { key: "done", label: "已结单" },
];

function resolveTicketBody(ticket: Pick<TeamTicketRecord, "description" | "useCase">): string {
  return ticket.description ?? ticket.useCase ?? "";
}

function deriveUseCaseSummary(markdown: string, fallbackTitle: string): string {
  const plain = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/gm, "")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const source = plain || fallbackTitle.trim();
  return Array.from(source).slice(0, USE_CASE_LIMIT).join("");
}

function InlineReporterCell({
  ticket,
  epic,
  disabled,
}: {
  ticket: TeamTicketRecord;
  epic?: Pick<TicketEpicRecord, "createdBy">;
  disabled?: boolean;
}) {
  const hub = useFlowStore(s => s.snapshot.teamHub);
  const members = hub.members;
  const value = resolveTicketReporter(ticket, epic);
  const mine = isAssignedTo(value, hub.self);
  const isFallback = !ticket.reporter?.trim() && Boolean(value);
  const titleHint = value
    ? (isFallback ? `提单人：${value}（默认回退，点击修改）` : `提单人：${value}（点击修改）`)
    : "点击填写提单人";
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const commit = async (next: string) => {
    const trimmed = next.trim();
    if (!trimmed || trimmed === value) {
      setEditing(null);
      return;
    }
    setSaving(true);
    try {
      await flow().dispatchCommand({
        type: "ticket.update",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        reporter: trimmed,
      });
      setEditing(null);
    } finally {
      setSaving(false);
    }
  };

  if (editing !== null) {
    return <div className="inline-assignee-edit" onClick={e => e.stopPropagation()}>
      <input
        autoFocus
        aria-label={`${ticket.id} 提单人`}
        value={editing}
        disabled={saving}
        placeholder="输入提单人"
        onChange={e => setEditing(e.target.value)}
        onBlur={() => report(commit(editing))}
        onKeyDown={e => {
          if (e.key === "Enter") { e.preventDefault(); report(commit(editing)); }
          if (e.key === "Escape") { e.preventDefault(); setEditing(null); }
        }}
      />
    </div>;
  }

  const inRoster = members.some(m => isAssignedTo(value, m));

  if (members.length > 0) {
    const selectVal = inRoster
      ? (() => {
          const matched = members.find(m => isAssignedTo(value, m))!;
          const duplicate = members.some(n => n.id !== matched.id && n.name === matched.name);
          return duplicate ? "@" + matched.handle : matched.name;
        })()
      : value ? "__custom__" : "";
    return <div className="inline-assignee-wrap" onClick={e => e.stopPropagation()}>
      <select
        aria-label={`${ticket.id} 提单人`}
        className="bitable-assignee-select"
        data-mine={mine}
        data-role="reporter"
        disabled={disabled || saving}
        title={titleHint}
        value={selectVal}
        onChange={e => {
          const val = e.target.value;
          if (val === "__manual__") {
            setEditing(value);
          } else if (val && val !== "__custom__") {
            report(commit(val));
          }
        }}
      >
        {!value && <option value="">未填写</option>}
        {!inRoster && value && <option value="__custom__">{value}</option>}
        {members.map(m => {
          const duplicate = members.some(n => n.id !== m.id && n.name === m.name);
          const optionValue = duplicate ? "@" + m.handle : m.name;
          const optionLabel = duplicate ? `${m.name} · @${m.handle}` : m.name;
          return <option key={m.id} value={optionValue}>{m.online ? "● " : "○ "}{optionLabel}</option>;
        })}
        <option value="__manual__">手动填写…</option>
      </select>
    </div>;
  }

  return <button
    type="button"
    className="bitable-person-btn"
    data-mine={mine}
    data-role="reporter"
    disabled={disabled || saving}
    title={titleHint}
    onClick={e => {
      e.stopPropagation();
      setEditing(value);
    }}
  >
    <span className="person-avatar">{(value || "?").slice(0, 1).toUpperCase()}</span>
    <span className="truncate">{value || "未填写"}</span>
  </button>;
}

interface MentionCandidate {
  key: string;
  name: string;
  handle?: string;
  insertText: string;
  online?: boolean;
  isSelf: boolean;
  source: "hub" | "participant";
}

function findMentionTrigger(text: string, cursor: number): { start: number; query: string } | null {
  const before = text.slice(0, cursor);
  const match = /(?:^|[\s\n(（[【,:：;；])@([^\s@]{0,32})$/.exec(before);
  if (!match) return null;
  const query = match[1];
  const start = before.length - query.length - 1;
  return { start, query };
}

function buildMentionCandidates(
  hub: TeamHubStatus,
  ticket: TeamTicketRecord,
  epic?: TicketEpicRecord,
  siblings: TeamTicketRecord[] = [],
): MentionCandidate[] {
  const result: MentionCandidate[] = [];
  const seenKeys = new Set<string>();

  for (const member of hub.members) {
    const duplicate = hub.members.some(other => other.id !== member.id && other.name === member.name);
    const insertText = duplicate ? member.handle : member.name;
    seenKeys.add(member.name.toLowerCase());
    seenKeys.add(member.handle.toLowerCase());
    result.push({
      key: `hub:${member.id}`,
      name: member.name,
      handle: member.handle,
      insertText,
      online: Boolean(member.online),
      isSelf: isAssignedTo(member.id, hub.self),
      source: "hub",
    });
  }

  const extras = [
    hub.self?.name,
    ticket.assignee,
    ticket.reviewer,
    ticket.reporter,
    epic?.createdBy,
    ...siblings.flatMap(s => [s.assignee, s.reviewer, s.reporter]),
    ...(ticket.comments?.map(c => c.author) ?? []),
  ];

  for (const raw of extras) {
    const clean = raw?.trim().replace(/^@/, "");
    if (!clean) continue;
    const lowered = clean.toLowerCase();
    if (seenKeys.has(lowered)) continue;
    if (hub.members.some(m => isAssignedTo(clean, m))) continue;
    seenKeys.add(lowered);
    result.push({
      key: `p:${lowered}`,
      name: clean,
      insertText: clean,
      isSelf: isAssignedTo(clean, hub.self),
      source: "participant",
    });
  }

  result.sort((a, b) => {
    if (a.source !== b.source) return a.source === "hub" ? -1 : 1;
    if (Boolean(a.online) !== Boolean(b.online)) return a.online ? -1 : 1;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  return result;
}

function formatCommentTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function renderCommentBody(body: string) {
  const parts = body.split(/(@[^\s@，。；：、,.!?)）\]】]+)/g);
  return parts.map((part, idx) =>
    part.startsWith("@") && part.length > 1
      ? <span key={idx} className="drawer-comment-mention">{part}</span>
      : <span key={idx}>{part}</span>
  );
}

function TicketComments({
  ticket,
  epic,
  siblings,
  disabled,
}: {
  ticket: TeamTicketRecord;
  epic?: TicketEpicRecord;
  siblings: TeamTicketRecord[];
  disabled?: boolean;
}) {
  const hub = useFlowStore(s => s.snapshot.teamHub);
  const [draft, setDraft] = useState("");
  const [cursorPos, setCursorPos] = useState(0);
  const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null);
  const [activeMentionIdx, setActiveMentionIdx] = useState(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setDraft("");
    setCursorPos(0);
    setMentionDismissedAt(null);
    setActiveMentionIdx(0);
    setError("");
  }, [ticket.projectId, ticket.id]);

  const comments = ticket.comments ?? [];
  const rejectCount = comments.filter(c => c.kind === "reject").length;

  const allCandidates = useMemo(
    () => buildMentionCandidates(hub, ticket, epic, siblings),
    [hub, ticket, epic, siblings],
  );

  const mention = useMemo(() => findMentionTrigger(draft, cursorPos), [draft, cursorPos]);

  const mentionCandidates = useMemo(() => {
    if (!mention || mention.start === mentionDismissedAt) return [];
    const q = mention.query.trim().toLowerCase();
    if (!q) return allCandidates;
    return allCandidates.filter(c =>
      c.name.toLowerCase().includes(q) ||
      (c.handle && c.handle.toLowerCase().includes(q))
    );
  }, [mention, mentionDismissedAt, allCandidates]);

  const showMentionMenu = mentionCandidates.length > 0;
  const safeMentionIdx = showMentionMenu ? Math.min(activeMentionIdx, mentionCandidates.length - 1) : 0;

  const insertMention = (candidate: MentionCandidate) => {
    if (!mention) return;
    const before = draft.slice(0, mention.start);
    const after = draft.slice(cursorPos);
    const inserted = `@${candidate.insertText} `;
    const nextDraft = before + inserted + after;
    const nextCursor = before.length + inserted.length;
    setDraft(nextDraft);
    setCursorPos(nextCursor);
    setMentionDismissedAt(null);
    setActiveMentionIdx(0);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const triggerMentionInsert = () => {
    const el = inputRef.current;
    const pos = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, pos);
    const after = draft.slice(el?.selectionEnd ?? pos);
    const needsSpace = before.length > 0 && !/[\s\n(（[【,:：;；]$/.test(before);
    const inserted = (needsSpace ? " " : "") + "@";
    const nextDraft = before + inserted + after;
    const nextCursor = before.length + inserted.length;
    setDraft(nextDraft);
    setCursorPos(nextCursor);
    setMentionDismissedAt(null);
    setActiveMentionIdx(0);
    requestAnimationFrame(() => {
      const target = inputRef.current;
      if (!target) return;
      target.focus();
      target.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const charLen = Array.from(draft.trim()).length;
  const overLimit = charLen > COMMENT_LIMIT;

  const submitComment = async () => {
    const clean = draft.trim();
    if (!clean || sending || disabled) return;
    if (Array.from(clean).length > COMMENT_LIMIT) {
      setError(`评论内容请控制在 ${COMMENT_LIMIT} 字以内`);
      return;
    }
    setSending(true);
    setError("");
    try {
      await flow().dispatchCommand({
        type: "ticket.comment.add",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        body: clean,
        kind: "comment",
      });
      setDraft("");
      setCursorPos(0);
      setMentionDismissedAt(null);
      setActiveMentionIdx(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      flow().clearError();
    } finally {
      setSending(false);
    }
  };

  return <section className="drawer-section drawer-comments-section" aria-label="评论讨论区">
    <div className="drawer-section-head">
      <span className="drawer-comments-title">
        <MessageSquare size={12}/>
        评论讨论 ({comments.length})
      </span>
      <div className="drawer-comments-meta">
        {rejectCount > 0 && (
          <span className="drawer-reject-summary-pill">
            <RotateCcw size={10}/>含 {rejectCount} 条打回记录
          </span>
        )}
        {hub.connected && <small className="drawer-hub-live-tag">Hub 实时同步</small>}
      </div>
    </div>

    {comments.length > 0 ? (
      <div className="drawer-comment-list" role="list" aria-label="单子评论列表">
        {comments.map(comment => {
          const kind = comment.kind ?? "comment";
          const isReject = kind === "reject";
          const isStatusChange = kind === "status_change";
          const isMine = isAssignedTo(comment.author, hub.self);
          return <article
            key={comment.id}
            role="listitem"
            className={
              "drawer-comment-item" +
              (isReject ? " is-reject" : isStatusChange ? " is-status-change" : "")
            }
            data-comment-kind={kind}
          >
            <header className="drawer-comment-head">
              <span className="person-avatar drawer-comment-avatar" data-reject={isReject}>
                {(comment.author || "?").slice(0, 1).toUpperCase()}
              </span>
              <strong className="drawer-comment-author truncate" data-mine={isMine}>
                {comment.author}{isMine ? " (我)" : ""}
              </strong>
              {isReject && (
                <span className="drawer-comment-badge is-reject">
                  <RotateCcw size={10}/>打回修改
                </span>
              )}
              {isStatusChange && (
                <span className="drawer-comment-badge is-status">状态变更</span>
              )}
              <time
                className="drawer-comment-time"
                dateTime={comment.createdAt}
                title={formatCommentTimestamp(comment.createdAt)}
              >
                {relativeTime(comment.createdAt)}
              </time>
            </header>
            <div className="drawer-comment-body">{renderCommentBody(comment.body)}</div>
          </article>;
        })}
      </div>
    ) : (
      <p className="drawer-muted">暂无评论，输入 @ 可快速选择团队成员，Ctrl+Enter 发送</p>
    )}

    <div className="drawer-comment-composer">
      {showMentionMenu && (
        <div className="drawer-mention-menu" role="listbox" aria-label="选择团队成员">
          <div className="drawer-mention-head">提及团队成员（↑↓ 切换，Enter 选择）</div>
          {mentionCandidates.map((member, idx) => (
            <button
              key={member.key}
              type="button"
              role="option"
              aria-selected={idx === safeMentionIdx}
              className={"drawer-mention-option" + (idx === safeMentionIdx ? " is-active" : "")}
              onMouseDown={e => e.preventDefault()}
              onMouseEnter={() => setActiveMentionIdx(idx)}
              onClick={() => insertMention(member)}
            >
              <span className="person-avatar">{member.name.slice(0, 1).toUpperCase()}</span>
              <span className="drawer-mention-name truncate">{member.name}</span>
              {member.handle && <span className="drawer-mention-handle truncate">@{member.handle}</span>}
              {member.isSelf && <span className="drawer-mention-self">我</span>}
              {member.source === "hub" && (
                <span className="hub-dot" data-online={Boolean(member.online)} aria-label={member.online ? "在线" : "离线"}/>
              )}
            </button>
          ))}
        </div>
      )}

      <textarea
        ref={inputRef}
        aria-label="发表评论"
        className="drawer-comment-input"
        rows={3}
        value={draft}
        disabled={disabled || sending}
        placeholder="发表评论，输入 @ 选择团队成员，Ctrl+Enter 快速发送…"
        onChange={e => {
          setDraft(e.target.value);
          setCursorPos(e.target.selectionStart ?? e.target.value.length);
          setMentionDismissedAt(null);
          setActiveMentionIdx(0);
          if (error) setError("");
        }}
        onClick={e => setCursorPos(e.currentTarget.selectionStart ?? draft.length)}
        onKeyUp={e => {
          if (!["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) {
            setCursorPos(e.currentTarget.selectionStart ?? draft.length);
          }
        }}
        onKeyDown={e => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void submitComment();
            return;
          }
          if (!showMentionMenu) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActiveMentionIdx(i => (i + 1) % mentionCandidates.length);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActiveMentionIdx(i => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
          } else if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            insertMention(mentionCandidates[safeMentionIdx]);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            if (mention) setMentionDismissedAt(mention.start);
          }
        }}
      />

      <div className="drawer-comment-toolbar">
        <button
          type="button"
          className="drawer-mention-trigger"
          disabled={disabled || sending || allCandidates.length === 0}
          title={allCandidates.length ? "插入 @ 提及团队成员" : "暂无可提及成员"}
          aria-label="提及团队成员"
          onClick={triggerMentionInsert}
        >
          <AtSign size={12}/>提及成员
        </button>
        {charLen > 0 && (
          <small className={"drawer-char-count" + (overLimit ? " is-over-limit" : "")}>
            {charLen}/{COMMENT_LIMIT}
          </small>
        )}
        <span className="spacer"/>
        <small className="drawer-comment-shortcut">Ctrl+Enter 发送</small>
        <button
          type="button"
          className="primary drawer-comment-send"
          disabled={disabled || sending || !draft.trim() || overLimit}
          onClick={() => void submitComment()}
        >
          <Send size={12}/>{sending ? "发送中…" : "发送评论"}
        </button>
      </div>

      {error && <span role="alert" className="error-text">{error}</span>}
    </div>
  </section>;
}

export function TicketDrawer({
  ticket,
  epic,
  siblings,
  wt,
  onUploadGit,
  onRevealDemo,
  onClose,
  autoSaveDelayMs = DRAWER_AUTOSAVE_DEBOUNCE_MS,
}: {
  ticket: TeamTicketRecord;
  epic?: TicketEpicRecord;
  siblings: TeamTicketRecord[];
  wt: WorktreeRecord;
  onUploadGit?: (ticket: TeamTicketRecord) => void;
  onRevealDemo?: (projectId: string, tempId: string) => void;
  onClose: () => void;
  autoSaveDelayMs?: number;
}) {
  const hub = useFlowStore(s => s.snapshot.teamHub);
  const project = useFlowStore(s => s.snapshot.projects.find(p => p.id === ticket.projectId));
  const localTempTickets = useFlowStore(s => s.snapshot.localTempTickets);
  const worktrees = useFlowStore(s => s.snapshot.worktrees);
  const linkedWorktree = useMemo(
    () => worktrees.find(w => w.projectId === ticket.projectId && w.id === ticket.worktreeId && w.status !== "archived"),
    [worktrees, ticket.projectId, ticket.worktreeId],
  );
  const localDemo = useMemo(
    () => findLocalDemoForTicket(ticket, localTempTickets),
    [ticket, localTempTickets],
  );
  const linkedDemo = useMemo(
    () => resolveLinkedDemoInfo(ticket, localDemo),
    [ticket, localDemo],
  );
  const demoLiveWorktree = useMemo(
    () => (localDemo?.worktreeId
      ? worktrees.find(w => w.projectId === ticket.projectId && w.id === localDemo.worktreeId && w.status !== "archived")
      : undefined),
    [worktrees, ticket.projectId, localDemo?.worktreeId],
  );
  const demoLocalCleaned = Boolean(
    linkedDemo && (linkedDemo.isLocalCleaned || (linkedDemo.localDemo && !demoLiveWorktree && Boolean(linkedDemo.displayBranch))),
  );
  const localCheckout = Boolean(linkedWorktree);
  const linkedWorkspaceLabel = linkedWorktree && !linkedWorktree.isMainCheckout ? worktreeName(linkedWorktree) : undefined;
  const mine = isAssignedTo(ticket.assignee, hub.self);
  const canUploadGit = ticket.status === "done" && Boolean(project?.isGitRepo);

  const initialBody = resolveTicketBody(ticket);
  const ticketRefKey = `${ticket.projectId}:${ticket.id}`;
  const [title, setTitle] = useState(ticket.title);
  const [bodyText, setBodyText] = useState(initialBody);
  const [verifyCommand, setVerifyCommand] = useState(ticket.verifyCommand ?? "");
  const [descMode, setDescMode] = useState<"edit" | "preview">(() => (initialBody.trim() ? "preview" : "edit"));
  const [newCheck, setNewCheck] = useState("");
  const [newTag, setNewTag] = useState("");
  const [busy, setBusy] = useState(false);
  const [fileDragging, setFileDragging] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [localUploadOpen, setLocalUploadOpen] = useState(false);
  const [autoSave, setAutoSave] = useState<AutoSaveState>({ status: "idle" });

  const openUpload = () => {
    if (onUploadGit) onUploadGit(ticket);
    else setLocalUploadOpen(true);
  };

  const drawerRef = useRef<HTMLElement>(null);
  const mountedRef = useRef(true);
  const skipUnmountFlushRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightKeyRef = useRef<string | null>(null);
  const followUpFlushRef = useRef(false);
  const lastSubmittedRef = useRef<{ key: string; signature: string } | null>(null);

  const syncedRef = useRef<SyncedBaseline>({
    key: ticketRefKey,
    title: ticket.title,
    body: initialBody,
    verifyCommand: ticket.verifyCommand ?? "",
    useCase: ticket.useCase,
  });

  const draftRef = useRef<DraftSnapshot>({
    key: ticketRefKey,
    projectId: ticket.projectId,
    ticketId: ticket.id,
    title: ticket.title,
    bodyText: initialBody,
    verifyCommand: ticket.verifyCommand ?? "",
  });

  const clearDebounceTimer = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const flushDraft = useCallback(async (
    draft: DraftSnapshot,
    baseline: SyncedBaseline,
    opts?: { background?: boolean; force?: boolean },
  ): Promise<boolean> => {
    if (!opts?.background) {
      clearDebounceTimer();
    }
    const plan = buildAutoSavePlan(draft, baseline);
    if (!plan) {
      if (!opts?.background && mountedRef.current && draftRef.current.key === draft.key) {
        setAutoSave(prev => (prev.status === "pending" || prev.status === "error" ? { status: "idle" } : prev));
      }
      return true;
    }
    if (!plan.ok) {
      if (!opts?.background && mountedRef.current && draftRef.current.key === draft.key) {
        setAutoSave({ status: "error", message: plan.error });
      }
      return false;
    }

    const signature = JSON.stringify([
      plan.normalized.title,
      plan.normalized.body,
      plan.normalized.verifyCommand,
    ]);
    if (
      !opts?.force &&
      lastSubmittedRef.current?.key === draft.key &&
      lastSubmittedRef.current.signature === signature
    ) {
      return true;
    }

    if (opts?.background) {
      const stillExists = flow().snapshot.teamTickets.some(
        t => t.projectId === draft.projectId && t.id === draft.ticketId
      );
      if (!stillExists) return true;
    }

    if (!opts?.background && inFlightKeyRef.current === draft.key) {
      followUpFlushRef.current = true;
      return true;
    }

    lastSubmittedRef.current = { key: draft.key, signature };
    if (!opts?.background) {
      inFlightKeyRef.current = draft.key;
      if (mountedRef.current && draftRef.current.key === draft.key) {
        setAutoSave({ status: "saving" });
      }
    }

    try {
      await flow().dispatchCommand(plan.payload);
      if (mountedRef.current && draftRef.current.key === draft.key) {
        syncedRef.current = {
          key: draft.key,
          ...plan.normalized,
        };
        const remainingPlan = buildAutoSavePlan(draftRef.current, syncedRef.current);
        if (!remainingPlan) {
          setAutoSave({ status: "saved" });
        } else if (followUpFlushRef.current) {
          followUpFlushRef.current = false;
          if (inFlightKeyRef.current === draft.key) inFlightKeyRef.current = null;
          return await flushDraft(draftRef.current, syncedRef.current);
        } else {
          setAutoSave({ status: "pending" });
        }
      }
      return true;
    } catch (err) {
      if (
        lastSubmittedRef.current?.key === draft.key &&
        lastSubmittedRef.current.signature === signature
      ) {
        lastSubmittedRef.current = null;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (!opts?.background && mountedRef.current && draftRef.current.key === draft.key) {
        flow().clearError();
        setAutoSave({ status: "error", message });
      } else {
        flow().clearError();
        notice(`${draft.ticketId} 自动保存失败：${message}`);
      }
      return false;
    } finally {
      if (!opts?.background && inFlightKeyRef.current === draft.key) {
        inFlightKeyRef.current = null;
      }
    }
  }, [clearDebounceTimer]);

  const flushCurrentDraft = useCallback((opts?: { force?: boolean }) => {
    return flushDraft(draftRef.current, syncedRef.current, opts);
  }, [flushDraft]);

  const scheduleAutoSave = useCallback((nextDraft: DraftSnapshot) => {
    clearDebounceTimer();
    const plan = buildAutoSavePlan(nextDraft, syncedRef.current);
    if (!plan) {
      setAutoSave(prev => (prev.status === "pending" || prev.status === "error" ? { status: "idle" } : prev));
      return;
    }
    if (!plan.ok) {
      setAutoSave({ status: "error", message: plan.error });
      return;
    }
    setAutoSave(prev => (prev.status === "saving" ? prev : { status: "pending" }));
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void flushDraft(draftRef.current, syncedRef.current);
    }, autoSaveDelayMs);
  }, [autoSaveDelayMs, clearDebounceTimer, flushDraft]);

  const updateTitle = (nextTitle: string) => {
    setTitle(nextTitle);
    const nextDraft: DraftSnapshot = { ...draftRef.current, title: nextTitle };
    draftRef.current = nextDraft;
    scheduleAutoSave(nextDraft);
  };

  const updateBodyText = (nextBody: string) => {
    setBodyText(nextBody);
    const nextDraft: DraftSnapshot = { ...draftRef.current, bodyText: nextBody };
    draftRef.current = nextDraft;
    scheduleAutoSave(nextDraft);
  };

  const updateVerifyCommand = (nextVerify: string) => {
    setVerifyCommand(nextVerify);
    const nextDraft: DraftSnapshot = { ...draftRef.current, verifyCommand: nextVerify };
    draftRef.current = nextDraft;
    scheduleAutoSave(nextDraft);
  };

  const revertDraft = () => {
    clearDebounceTimer();
    const base = syncedRef.current;
    setTitle(base.title);
    setBodyText(base.body);
    setVerifyCommand(base.verifyCommand);
    draftRef.current = {
      key: base.key,
      projectId: ticket.projectId,
      ticketId: ticket.id,
      title: base.title,
      bodyText: base.body,
      verifyCommand: base.verifyCommand,
    };
    setAutoSave({ status: "idle" });
  };

  const handleClose = useCallback(() => {
    clearDebounceTimer();
    if (!skipUnmountFlushRef.current) {
      void flushDraft(draftRef.current, syncedRef.current, { background: true });
    }
    onClose();
  }, [clearDebounceTimer, flushDraft, onClose]);

  const uploader = useTicketAttachmentUploader(ticket, busy);
  const uploaderRef = useRef(uploader);
  uploaderRef.current = uploader;

  // Flush any pending unsaved draft on drawer unmount unless explicitly deleted.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearDebounceTimer();
      if (!skipUnmountFlushRef.current) {
        void flushDraft(draftRef.current, syncedRef.current, { background: true });
      }
    };
  }, [clearDebounceTimer, flushDraft]);

  // Flush previous ticket's pending edits before switching tickets; preserve unsaved text edits on metadata-only updates.
  useEffect(() => {
    const nextKey = `${ticket.projectId}:${ticket.id}`;
    const nextBody = resolveTicketBody(ticket);
    const nextVerify = ticket.verifyCommand ?? "";
    const prevBaseline = syncedRef.current;
    const prevDraft = draftRef.current;

    if (prevBaseline.key !== nextKey) {
      clearDebounceTimer();
      followUpFlushRef.current = false;
      void flushDraft(prevDraft, prevBaseline, { background: true });

      syncedRef.current = {
        key: nextKey,
        title: ticket.title,
        body: nextBody,
        verifyCommand: nextVerify,
        useCase: ticket.useCase,
      };
      draftRef.current = {
        key: nextKey,
        projectId: ticket.projectId,
        ticketId: ticket.id,
        title: ticket.title,
        bodyText: nextBody,
        verifyCommand: nextVerify,
      };
      lastSubmittedRef.current = null;

      setTitle(ticket.title);
      setBodyText(nextBody);
      setVerifyCommand(nextVerify);
      setDescMode(nextBody.trim() ? "preview" : "edit");
      setNewCheck("");
      setNewTag("");
      setRejecting(false);
      setLocalUploadOpen(false);
      setAutoSave({ status: "idle" });
      return;
    }

    const nextTitleState = draftRef.current.title === prevBaseline.title ? ticket.title : draftRef.current.title;
    const nextBodyState = draftRef.current.bodyText === prevBaseline.body ? nextBody : draftRef.current.bodyText;
    const nextVerifyState = draftRef.current.verifyCommand === prevBaseline.verifyCommand ? nextVerify : draftRef.current.verifyCommand;

    setTitle(nextTitleState);
    setBodyText(nextBodyState);
    setVerifyCommand(nextVerifyState);

    syncedRef.current = {
      key: nextKey,
      title: ticket.title,
      body: nextBody,
      verifyCommand: nextVerify,
      useCase: ticket.useCase,
    };
    draftRef.current = {
      key: nextKey,
      projectId: ticket.projectId,
      ticketId: ticket.id,
      title: nextTitleState,
      bodyText: nextBodyState,
      verifyCommand: nextVerifyState,
    };
  }, [
    ticket.projectId, ticket.id, ticket.updatedAt, ticket.title, ticket.description,
    ticket.useCase, ticket.verifyCommand, clearDebounceTimer, flushDraft,
  ]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector(".popup, dialog[open], .drawer-mention-menu")) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
          (e.target as HTMLElement).blur();
          return;
        }
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleClose]);

  // Allow Ctrl+V screenshot paste while drawer is open even when focus is on document.body
  useEffect(() => {
    const onWindowPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented) return;
      if (document.querySelector(".popup, dialog[open]")) return;
      const target = e.target as HTMLElement | null;
      if (target && drawerRef.current?.contains(target)) return;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      const files = extractClipboardFiles(e.clipboardData);
      if (!files.length) return;
      e.preventDefault();
      void uploaderRef.current.uploadFiles(files);
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, []);

  const bodyLen = Array.from(bodyText).length;
  const bodyOverLimit = bodyLen > DESCRIPTION_LIMIT;
  const bodyDirty = bodyText.trim() !== syncedRef.current.body.trim();
  const dirty =
    title.trim() !== syncedRef.current.title ||
    bodyDirty ||
    verifyCommand.trim() !== syncedRef.current.verifyCommand;

  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try { await action(); }
    finally { setBusy(false); }
  };

  const addTags = () => {
    const parsed = parseTagsInput(newTag);
    if (!parsed.length) return;
    const current = ticket.tags ?? [];
    const next = [...current];
    for (const tag of parsed) {
      if (Array.from(tag).length > TAG_LIMIT || /[\x00-\x1f]/.test(tag)) {
        return notice(`标签长度不能超过 ${TAG_LIMIT} 字`);
      }
      if (!next.includes(tag)) next.push(tag);
    }
    if (next.length === current.length) {
      setNewTag("");
      return notice("标签已存在");
    }
    if (next.length > MAX_TAGS) {
      return notice(`标签数量不能超过 ${MAX_TAGS} 个`);
    }
    report(run(async () => {
      await flow().dispatchCommand({
        type: "ticket.update",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        tags: next,
      });
      setNewTag("");
    }));
  };

  const removeTag = (tagToRemove: string) => {
    const current = ticket.tags ?? [];
    const next = current.filter(t => t !== tagToRemove);
    report(run(async () => {
      await flow().dispatchCommand({
        type: "ticket.update",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        tags: next,
      });
    }));
  };

  const addCheckItem = () => {
    const text = newCheck.trim();
    if (!text) return;
    report(run(async () => {
      await flow().dispatchCommand({
        type: "ticket.update",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        acceptance: [...ticket.acceptance, { id: crypto.randomUUID(), text, checked: false }],
      });
      setNewCheck("");
    }));
  };

  const removeCheckItem = (checkId: string) => {
    if (ticket.acceptance.length <= 1) return notice("正式单至少需要保留 1 条验收标准");
    report(run(async () => {
      await flow().dispatchCommand({
        type: "ticket.update",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        acceptance: ticket.acceptance.filter(i => i.id !== checkId),
      });
    }));
  };

  const toggleDependency = (depId: string) => {
    const has = ticket.dependsOn.includes(depId);
    const nextDeps = has ? ticket.dependsOn.filter(d => d !== depId) : [...ticket.dependsOn, depId];
    report(run(async () => {
      await flow().dispatchCommand({
        type: "ticket.update",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        dependsOn: nextDeps,
      });
    }));
  };

  const handleDrawerPaste = (e: React.ClipboardEvent<HTMLElement>) => {
    const files = extractClipboardFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    void uploader.uploadFiles(files);
  };

  const handleDrawerDragOver = (e: React.DragEvent<HTMLElement>) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    if (!fileDragging) setFileDragging(true);
  };

  const handleDrawerDragLeave = (e: React.DragEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setFileDragging(false);
    }
  };

  const handleDrawerDrop = (e: React.DragEvent<HTMLElement>) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    setFileDragging(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length) void uploader.uploadFiles(files);
  };

  const resolvedKind = resolveTicketKind(ticket.kind);
  const resolvedReviewer = resolveTicketReviewer(ticket, epic);
  const isMyReview = isAssignedTo(resolvedReviewer, hub.self);
  const currentStepIdx = WORKFLOW_STEPS.findIndex(s => s.key === ticket.status);
  const tags = ticket.tags ?? [];
  const otherSiblings = siblings.filter(s => s.id !== ticket.id);
  const waiting = ticket.dependsOn.filter(dep => !siblings.some(s => s.id === dep && s.status === "done"));
  const checkedCount = ticket.acceptance.filter(i => i.checked).length;
  const canStart = ticket.status === "open" || (ticket.status === "in_progress" && mine && !localCheckout);
  const otherOwner = hub.paired && !mine && !!ticket.assignee;
  const canReview = ticket.status === "in_review" || (ticket.uiVerify && ticket.uiVerify.mode !== "none");

  return <aside
    ref={drawerRef}
    className={"ticket-drawer" + (fileDragging ? " is-file-dragging" : "")}
    aria-label={`单子详情 ${ticket.id}`}
    onPaste={handleDrawerPaste}
    onDragOver={handleDrawerDragOver}
    onDragLeave={handleDrawerDragLeave}
    onDrop={handleDrawerDrop}
  >
    <header className="drawer-header">
      <div className="drawer-header-meta">
        <code className="drawer-ticket-id">{ticket.id}</code>
        <TicketKindBadge kind={resolvedKind} compact/>
        <ProjectBadge projectId={ticket.projectId}/>
        <span className="truncate drawer-epic-tag" title={epic?.title}>
          {epic ? `${epic.id} · ${epic.title}` : ticket.epicId}
        </span>
        {ticket.gitDelivery && (
          <TicketGitDeliveryBadge
            delivery={ticket.gitDelivery}
            compact
            onClick={canUploadGit ? openUpload : undefined}
          />
        )}
      </div>
      <div className="drawer-header-tools">
        {autoSave.status !== "idle" && (
          <div
            className={`drawer-autosave-status is-${autoSave.status}`}
            role="status"
            aria-live="polite"
            data-autosave-status={autoSave.status}
          >
            {autoSave.status === "saving" && (
              <>
                <LoaderCircle size={11} className="animate-spin"/>
                <span>保存中…</span>
              </>
            )}
            {autoSave.status === "saved" && (
              <>
                <Check size={11}/>
                <span>已保存</span>
              </>
            )}
            {autoSave.status === "pending" && (
              <>
                <span className="drawer-autosave-dot" aria-hidden="true"/>
                <span>待保存</span>
              </>
            )}
            {autoSave.status === "error" && (
              <>
                <AlertTriangle size={11}/>
                <span title={autoSave.message}>保存失败</span>
                <button
                  type="button"
                  className="drawer-autosave-retry"
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => void flushCurrentDraft({ force: true })}
                >
                  重试
                </button>
              </>
            )}
          </div>
        )}
        <IconButton label={`删除 ${ticket.id}`} onClick={() => show({
          type: "confirm",
          title: `删除 ${ticket.id}？`,
          accept: "删除单子",
          message: "同时解除其他子单对此单的依赖，保留工作区和聊天。",
          run: async () => {
            skipUnmountFlushRef.current = true;
            clearDebounceTimer();
            await flow().dispatchCommand({ type: "ticket.delete", projectId: ticket.projectId, ticketId: ticket.id });
            onClose();
          },
        })}><Trash2 size={14}/></IconButton>
        <IconButton label="关闭详情" onClick={handleClose}><X size={15}/></IconButton>
      </div>
    </header>

    {/* Feishu-style Horizontal 4-Stage Workflow Stepper */}
    <div className="drawer-workflow-bar">
      <nav className="drawer-stepper" aria-label="单子状态流程">
        {WORKFLOW_STEPS.map((step, idx) => {
          const isCurrent = idx === currentStepIdx;
          const isPassed = idx < currentStepIdx;
          const stepState = isCurrent ? "current" : isPassed ? "passed" : "upcoming";
          const blockedByDep = ticket.status === "open" && step.key !== "open" && waiting.length > 0;
          return <div key={step.key} className="drawer-step-slot">
            {idx > 0 && <span className="drawer-step-connector" data-passed={idx <= currentStepIdx} aria-hidden="true"/>}
            <button
              type="button"
              className="drawer-step-node"
              data-state={stepState}
              data-status={step.key}
              aria-current={isCurrent ? "step" : undefined}
              disabled={busy}
              title={
                isCurrent
                  ? `当前阶段：${step.label}`
                  : blockedByDep
                    ? `点击流转至「${step.label}」（需先完成前置单：${waiting.join("、")}）`
                    : `点击直接流转至「${step.label}」`
              }
              onClick={() => {
                if (isCurrent) return;
                report(run(() => setTicketStatus(ticket, step.key)));
              }}
            >
              <span className="drawer-step-dot" aria-hidden="true">
                {(isPassed || (isCurrent && step.key === "done")) ? <Check size={10} strokeWidth={3}/> : idx + 1}
              </span>
              <span className="drawer-step-label">{step.label}</span>
            </button>
          </div>;
        })}
      </nav>

      {ticket.status === "in_review" && (
        <div className="drawer-review-banner" data-mine={isMyReview}>
          <UserCheck size={13}/>
          <span className="drawer-review-label">当前验收人</span>
          <strong className="truncate">{resolvedReviewer || "未指定"}</strong>
          {isMyReview && <span className="bitable-my-review-badge">待我验收</span>}
          {!ticket.reviewer?.trim() && resolvedReviewer && (
            <span className="drawer-review-fallback">默认提单人/开单人</span>
          )}
        </div>
      )}
    </div>

    <div className="drawer-body">
      <div className="drawer-title-box">
        <input
          aria-label="单子标题"
          className="drawer-title-input"
          value={title}
          placeholder="单子标题"
          onChange={e => updateTitle(e.target.value)}
          onBlur={() => void flushCurrentDraft()}
          onKeyDown={e => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              void flushCurrentDraft({ force: true });
            }
          }}
        />
      </div>

      <div className="drawer-props-grid">
        <div className="drawer-prop-row">
          <span className="drawer-prop-key">类别</span>
          <div className="drawer-kind-row">
            <TicketKindBadge kind={resolvedKind} compact/>
            <select
              aria-label="单子类别"
              className="bitable-kind-select drawer-kind-select"
              data-kind={resolvedKind}
              disabled={busy}
              value={resolvedKind}
              onChange={e => report(run(() => flow().dispatchCommand({
                type: "ticket.update",
                projectId: ticket.projectId,
                ticketId: ticket.id,
                kind: e.target.value as TicketKind,
              })))}
            >
              {TICKET_KIND_KEYS.map(k => <option key={k} value={k}>{TICKET_KIND_LABELS[k]}</option>)}
            </select>
          </div>
        </div>

        <div className="drawer-prop-row">
          <span className="drawer-prop-key">优先级</span>
          <select
            aria-label="单子优先级"
            className="bitable-priority-select"
            data-priority={ticket.priority}
            disabled={busy}
            value={ticket.priority}
            onChange={e => report(run(() => flow().dispatchCommand({
              type: "ticket.update",
              projectId: ticket.projectId,
              ticketId: ticket.id,
              priority: e.target.value as TicketPriority,
            })))}
          >
            {PRIORITIES.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </div>

        <div className="drawer-prop-row">
          <span className="drawer-prop-key">负责人</span>
          <InlineAssigneeCell ticket={ticket} disabled={busy}/>
        </div>

        <div className="drawer-prop-row">
          <span className="drawer-prop-key">验收人</span>
          <InlineReviewerCell ticket={ticket} epic={epic} disabled={busy}/>
        </div>

        <div className="drawer-prop-row">
          <span className="drawer-prop-key">提单人</span>
          <InlineReporterCell ticket={ticket} epic={epic} disabled={busy}/>
        </div>

        <div className="drawer-prop-row is-tags">
          <span className="drawer-prop-key">标签</span>
          <div className="drawer-tags-editor">
            {tags.length > 0 && (
              <div className="drawer-tags-list">
                {tags.map(tag => (
                  <button
                    key={tag}
                    type="button"
                    className="ticket-tag-pill drawer-tag-pill"
                    disabled={busy}
                    title={`点击移除标签「${tag}」`}
                    aria-label={`移除标签 ${tag}`}
                    onClick={() => removeTag(tag)}
                  >
                    <span>{tag}</span>
                    <X size={10}/>
                  </button>
                ))}
              </div>
            )}
            <input
              aria-label="添加标签"
              className="drawer-tag-input"
              value={newTag}
              disabled={busy}
              placeholder={tags.length ? "+ 回车添加标签" : "输入标签，回车添加…"}
              onChange={e => setNewTag(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  addTags();
                }
              }}
            />
          </div>
        </div>

        <div className="drawer-prop-row">
          <span className="drawer-prop-key">执行模型</span>
          <TicketAgentField
            projectId={ticket.projectId}
            compact
            value={ticket.agentSpec}
            disabled={busy}
            onChange={next => report(run(() => flow().dispatchCommand({
              type: "ticket.update",
              projectId: ticket.projectId,
              ticketId: ticket.id,
              agentSpec: next ?? null,
            })))}
          />
        </div>
      </div>

      <TicketUiReviews ticket={ticket} disabled={busy || dirty}/>

      {linkedDemo && (
        <section className="drawer-section drawer-linked-demo-section" aria-label="关联 Demo 单">
          <div className="drawer-section-head">
            <span className="drawer-linked-demo-heading">
              <Link2 size={12}/>
              关联 Demo 单
            </span>
            <div className="drawer-linked-demo-badges">
              {linkedDemo.isRemoteRetained ? (
                <span className="demo-branch-pill is-retained">
                  {demoLocalCleaned ? "已留存远端 · 本地已清理" : "已留存远端分支"}
                </span>
              ) : linkedDemo.displayBranch ? (
                <span className="demo-branch-pill is-local">
                  {demoLocalCleaned ? "本地已清理" : "Demo 分支"}
                </span>
              ) : null}
            </div>
          </div>

          <div className="drawer-linked-demo-card">
            <div className="drawer-linked-demo-top">
              <code className="drawer-demo-id">{linkedDemo.tempId}</code>
              {linkedDemo.title && (
                <strong className="drawer-demo-title truncate" title={linkedDemo.title}>
                  {linkedDemo.title}
                </strong>
              )}
              <span className="drawer-demo-reporter">
                发起人：{linkedDemo.reporter || "未知"}
              </span>
              {linkedDemo.localDemo && onRevealDemo && (
                <button
                  type="button"
                  className="drawer-demo-jump-btn"
                  title={`跳回本机查看 Demo 单 ${linkedDemo.tempId}`}
                  onClick={() => onRevealDemo(ticket.projectId, linkedDemo.tempId)}
                >
                  <ExternalLink size={11}/>查看 Demo 单
                </button>
              )}
            </div>

            {linkedDemo.displayBranch ? (
              <div className="drawer-linked-demo-branch">
                <GitBranch size={12}/>
                <span className="drawer-demo-branch-label">Demo 分支</span>
                <code className="demo-branch-code" title={linkedDemo.displayBranch}>
                  {linkedDemo.displayBranch}
                </code>
                {linkedDemo.pushedCommit && (
                  <code className="demo-commit-sha" title={`远端留存提交 ${linkedDemo.pushedCommit}`}>
                    {linkedDemo.pushedCommit.slice(0, 7)}
                  </code>
                )}
                {linkedDemo.copyBranchName && (
                  <button
                    type="button"
                    className="demo-copy-btn"
                    aria-label="复制关联 Demo 分支"
                    title={`复制分支名 ${linkedDemo.copyBranchName}`}
                    onClick={() => copyText(linkedDemo.copyBranchName!)}
                  >
                    <Copy size={11}/>复制分支
                  </button>
                )}
              </div>
            ) : (
              <p className="drawer-muted">该关联 Demo 单未绑定独立 Git 分支</p>
            )}

            {linkedDemo.summary && (
              <div className="drawer-demo-summary">
                <span className="drawer-demo-summary-label">Demo 说明</span>
                <p className="drawer-demo-summary-text">{linkedDemo.summary}</p>
              </div>
            )}
          </div>
        </section>
      )}

      <section className="drawer-section">
        <div className="drawer-section-head">
          <span>正文描述</span>
          <div className="drawer-desc-tools">
            <small className={"drawer-char-count" + (bodyOverLimit ? " is-over-limit" : "")}>
              {bodyLen}/{DESCRIPTION_LIMIT}
            </small>
            <div className="drawer-mode-switch" role="group" aria-label="正文编辑与预览切换">
              <button
                type="button"
                aria-pressed={descMode === "edit"}
                onClick={() => setDescMode("edit")}
              >
                <PencilLine size={11}/>编辑
              </button>
              <button
                type="button"
                aria-pressed={descMode === "preview"}
                onClick={() => setDescMode("preview")}
              >
                <Eye size={11}/>预览
              </button>
            </div>
          </div>
        </div>

        {descMode === "edit" ? (
          <textarea
            aria-label="正文描述"
            className="drawer-markdown-textarea"
            rows={7}
            value={bodyText}
            placeholder="支持 Markdown（标题、列表、任务清单、代码块、表格等），最多 8000 字；失焦或停顿自动保存"
            onChange={e => updateBodyText(e.target.value)}
            onBlur={() => void flushCurrentDraft()}
            onKeyDown={e => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                void flushCurrentDraft({ force: true });
              }
            }}
          />
        ) : (
          <div
            className="drawer-markdown-preview"
            aria-label="正文描述预览"
            title="双击切换到编辑模式"
            onDoubleClick={() => setDescMode("edit")}
          >
            {bodyText.trim() ? (
              <Markdown
                remarkPlugins={[remarkGfm]}
                skipHtml
                components={{
                  img: ({ alt }) => <span className="drawer-md-img-fallback">{alt || "图片"}</span>,
                  a: ({ href, children }) => href && /^https?:\/\//i.test(href)
                    ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
                    : <span>{children}</span>,
                }}
              >
                {bodyText}
              </Markdown>
            ) : (
              <button type="button" className="drawer-md-empty" onClick={() => setDescMode("edit")}>
                暂无正文描述，点击开始编写 Markdown（最多 8000 字）…
              </button>
            )}
          </div>
        )}
        {bodyOverLimit && (
          <span role="alert" className="error-text">
            正文描述已超出 {DESCRIPTION_LIMIT} 字上限，请精简后再保存
          </span>
        )}
      </section>

      <section className="drawer-section">
        <div className="drawer-section-head">
          <span>验收命令</span>
        </div>
        <textarea
          aria-label="验收命令"
          rows={1}
          spellCheck={false}
          className="drawer-mono-input"
          value={verifyCommand}
          placeholder="例如：npm test 或 vitest run（可选，失焦自动保存）"
          onChange={e => updateVerifyCommand(e.target.value)}
          onBlur={() => void flushCurrentDraft()}
          onKeyDown={e => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              void flushCurrentDraft({ force: true });
            }
          }}
        />
        {autoSave.status === "error" && (
          <div className="drawer-save-bar is-error">
            <span role="alert" className="error-text drawer-autosave-err-msg">
              保存失败：{autoSave.message}
            </span>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onMouseDown={e => e.preventDefault()}
              onClick={revertDraft}
            >
              还原
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || bodyOverLimit || !title.trim()}
              onMouseDown={e => e.preventDefault()}
              onClick={() => void flushCurrentDraft({ force: true })}
            >
              <RotateCcw size={12}/>重试保存
            </button>
          </div>
        )}
        {dirty && autoSave.status !== "error" && (
          <div className="drawer-save-bar">
            <span className="drawer-dirty-hint">
              {autoSave.status === "saving" ? "正在自动保存…" : "有未保存修改（失焦或停顿自动保存）"}
            </span>
            <button
              type="button"
              className="secondary"
              disabled={busy || autoSave.status === "saving"}
              onMouseDown={e => e.preventDefault()}
              onClick={revertDraft}
            >
              还原
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || autoSave.status === "saving" || bodyOverLimit || !title.trim()}
              onMouseDown={e => e.preventDefault()}
              onClick={() => void flushCurrentDraft({ force: true })}
            >
              <Check size={13}/>保存修改
            </button>
          </div>
        )}
      </section>

      <section className="drawer-section">
        <div className="drawer-section-head">
          <span>前置依赖</span>
          {waiting.length > 0 && <span className="ticket-block">等待 {waiting.join("、")}</span>}
        </div>
        {ticket.dependsOn.length > 0 ? (
          <div className="drawer-dep-list">
            {ticket.dependsOn.map(depId => {
              const dep = siblings.find(s => s.id === depId);
              const done = dep?.status === "done";
              return <div key={depId} className="drawer-dep-item" data-done={done}>
                <code>{depId}</code>
                <span className="truncate">{dep?.title ?? "同母单子单"}</span>
                <span className={done ? "ticket-status" : "ticket-block"} data-status={done ? "done" : undefined}>
                  {done ? "已完成" : dep ? STATUS_LABELS[dep.status] : "未完成"}
                </span>
                <IconButton label={`移除前置 ${depId}`} disabled={busy} onClick={() => toggleDependency(depId)}>
                  <X size={12}/>
                </IconButton>
              </div>;
            })}
          </div>
        ) : (
          <p className="drawer-muted">无前置依赖，可随时开工</p>
        )}
        {otherSiblings.some(s => !ticket.dependsOn.includes(s.id)) && (
          <details className="drawer-dep-picker">
            <summary>+ 添加同母单前置子单</summary>
            <div className="ticket-row ticket-deps">
              {otherSiblings.filter(s => !ticket.dependsOn.includes(s.id)).map(s => (
                <button type="button" key={s.id} disabled={busy} title={s.title}
                  onClick={() => toggleDependency(s.id)}>
                  + {s.id} · {s.title.slice(0, 12)}
                </button>
              ))}
            </div>
          </details>
        )}
      </section>

      <section className="drawer-section">
        <div className="drawer-section-head">
          <span>验收清单</span>
          <span className="bitable-check-pill" data-complete={checkedCount === ticket.acceptance.length && ticket.acceptance.length > 0}>
            {checkedCount}/{ticket.acceptance.length}
          </span>
        </div>
        <div className="drawer-checklist">
          <TicketChecks
            ticket={ticket}
            onRemove={ticket.acceptance.length > 1 ? removeCheckItem : undefined}
          />
        </div>
        <div className="drawer-check-add">
          <input
            aria-label="新增验收项"
            value={newCheck}
            disabled={busy}
            placeholder="新增验收项，按回车添加…"
            onChange={e => setNewCheck(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                addCheckItem();
              }
            }}
          />
          <button type="button" className="secondary" disabled={busy || !newCheck.trim()} onClick={addCheckItem}>
            <Plus size={13}/>添加
          </button>
        </div>
      </section>

      <section className="drawer-section">
        <div className="drawer-section-head">
          <div className="drawer-attach-head-meta">
            <span>附件 ({ticket.attachments?.length ?? 0})</span>
            {(() => {
              const all = ticket.attachments ?? [];
              const imgCount = all.filter(a => a.kind === "image").length;
              const txtCount = all.length - imgCount;
              return all.length > 0 ? (
                <span className="drawer-attach-counts">
                  {[imgCount ? `${imgCount} 张图` : "", txtCount ? `${txtCount} 份文本` : ""].filter(Boolean).join(" · ")}
                </span>
              ) : null;
            })()}
            {linkedDemo && (ticket.attachments?.length ?? 0) > 0 && (
              <span className="drawer-attach-demo-pill" title={`包含来自 ${linkedDemo.tempId} 的图文资料`}>
                <Link2 size={10}/>含 Demo 图文资料
              </span>
            )}
          </div>
          <small>支持点击放大、拖拽或 Ctrl+V 贴图</small>
        </div>
        <TicketFiles ticket={ticket} editable disabled={busy} uploader={uploader}/>
      </section>

      {ticket.gitDelivery && (
        <section className="drawer-section">
          <div className="drawer-section-head"><span>Git 上传回执</span></div>
          <TicketGitDeliveryCard
            delivery={ticket.gitDelivery}
            policyMode={project?.gitDeliveryPolicy?.uploadMode ?? "branch_pr"}
          />
        </section>
      )}

      {(linkedWorkspaceLabel || ticket.branch || (ticket.uiVerify && ticket.uiVerify.mode !== "none") || !!ticket.targetPaths?.length) && (
        <section className="drawer-section">
          <div className="drawer-section-head"><span>研发上下文</span></div>
          <div className="drawer-context-list">
            {linkedWorkspaceLabel && (
              <div className="drawer-context-row">
                <Layers size={13}/>
                <span className="truncate" title={linkedWorkspaceLabel}>{linkedWorkspaceLabel}</span>
              </div>
            )}
            {ticket.branch && (
              <div className="drawer-context-row">
                <GitBranch size={13}/>
                <code className="truncate" title={ticket.branch}>{ticket.branch}</code>
                <IconButton label="复制分支名" onClick={() => copyText(ticket.branch!)}><Copy size={12}/></IconButton>
              </div>
            )}
            {ticket.uiVerify?.baselineNote && (
              <p className="drawer-muted">对比重点：{ticket.uiVerify.baselineNote}</p>
            )}
            {!!ticket.targetPaths?.length && (
              <p className="drawer-muted">涉及路径：{ticket.targetPaths.join("、")}</p>
            )}
          </div>
        </section>
      )}

      <TicketComments ticket={ticket} epic={epic} siblings={siblings} disabled={busy}/>
    </div>

    <footer className="drawer-footer">
      {canStart && (
        <button type="button" className="primary" disabled={busy || !!waiting.length || otherOwner}
          title={otherOwner ? "请由指定负责人开工，或先改派" : waiting.length ? "请先完成 " + waiting.join("、") : undefined}
          onClick={() => report(run(() => startTicket(ticket, wt)))}>
          {busy ? "认领中…" : "认领并开工"}
        </button>
      )}
      {ticket.status === "in_progress" && (
        <>
          {!canStart && (
            <button type="button" className="secondary" disabled={busy} onClick={() => enterTicket(ticket, wt)}>
              进入工作区
            </button>
          )}
          <button type="button" className="primary" disabled={busy}
            onClick={() => report(run(() => setTicketStatus(ticket, "in_review")))}>
            提交验收
          </button>
        </>
      )}
      {ticket.status === "in_review" && (
        <>
          <button type="button" className="secondary" disabled={busy}
            onClick={() => setRejecting(true)}>
            打回修改
          </button>
          <button type="button" className="primary" disabled={busy}
            onClick={() => report(run(() => setTicketStatus(ticket, "done")))}>
            完成结单
          </button>
        </>
      )}
      {canReview && (
        <button type="button" className="secondary" disabled={busy}
          onClick={() => enterTicket(ticket, wt, true)}>
          <Columns2 size={13}/>面板对比验收
        </button>
      )}
      {ticket.status === "done" && (
        <>
          {canUploadGit && (
            <button
              type="button"
              className={ticket.gitDelivery ? "secondary" : "primary"}
              disabled={busy}
              onClick={openUpload}
            >
              <Upload size={13}/>{ticket.gitDelivery ? "再次上传 Git" : "上传 Git"}
            </button>
          )}
          {localCheckout && (
            <button type="button" className="secondary" disabled={busy} onClick={() => enterTicket(ticket, wt)}>
              查看工作区
            </button>
          )}
          <button type="button" className="secondary" disabled={busy}
            onClick={() => report(run(() => setTicketStatus(ticket, "in_progress")))}>
            重新打开
          </button>
        </>
      )}
    </footer>

    {localUploadOpen && canUploadGit && (
      <TicketGitUploadDialog
        ticket={ticket}
        worktreeId={ticket.worktreeId}
        onClose={() => setLocalUploadOpen(false)}
      />
    )}

    {rejecting && (
      <RejectTicketDialog
        ticket={ticket}
        close={() => setRejecting(false)}
      />
    )}
  </aside>;
}
