import { useEffect, useRef, useState } from "react";
import { Check, Columns2, Copy, Eye, GitBranch, Link2, PencilLine, Plus, Trash2, UserCheck, X } from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  TeamTicketRecord, TicketEpicRecord, TicketKind, TicketPriority, TicketStatus, WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { copyText, flow, notice, report, show } from "../../workbench/actions";
import { IconButton } from "../../workbench/ui";
import { isAssignedTo } from "./TeamHubDialog";
import {
  extractClipboardFiles, TicketFiles, useTicketAttachmentUploader,
} from "./TicketAttachments";
import { setTicketStatus, TicketChecks, TicketUiReviews } from "./TicketReview";
import {
  enterTicket, InlineAssigneeCell, InlineReviewerCell, parseTagsInput, PRIORITIES, ProjectBadge,
  resolveTicketKind, resolveTicketReporter, resolveTicketReviewer, startTicket, STATUS_LABELS,
  TICKET_KIND_KEYS, TICKET_KIND_LABELS, TicketAgentField, TicketKindBadge,
} from "./ticketShared";

const DESCRIPTION_LIMIT = 8000;
const USE_CASE_LIMIT = 200;
const MAX_TAGS = 20;
const TAG_LIMIT = 32;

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

export function TicketDrawer({
  ticket,
  epic,
  siblings,
  wt,
  onClose,
}: {
  ticket: TeamTicketRecord;
  epic?: TicketEpicRecord;
  siblings: TeamTicketRecord[];
  wt: WorktreeRecord;
  onClose: () => void;
}) {
  const hub = useFlowStore(s => s.snapshot.teamHub);
  const localCheckout = useFlowStore(s =>
    s.snapshot.worktrees.some(w => w.id === ticket.worktreeId && w.status !== "archived")
  );
  const mine = isAssignedTo(ticket.assignee, hub.self);

  const initialBody = resolveTicketBody(ticket);
  const [title, setTitle] = useState(ticket.title);
  const [bodyText, setBodyText] = useState(initialBody);
  const [verifyCommand, setVerifyCommand] = useState(ticket.verifyCommand ?? "");
  const [descMode, setDescMode] = useState<"edit" | "preview">(() => (initialBody.trim() ? "preview" : "edit"));
  const [newCheck, setNewCheck] = useState("");
  const [newTag, setNewTag] = useState("");
  const [busy, setBusy] = useState(false);
  const [fileDragging, setFileDragging] = useState(false);

  const drawerRef = useRef<HTMLElement>(null);
  const syncedRef = useRef({
    key: `${ticket.projectId}:${ticket.id}`,
    title: ticket.title,
    body: initialBody,
    verifyCommand: ticket.verifyCommand ?? "",
  });

  const uploader = useTicketAttachmentUploader(ticket, busy);
  const uploaderRef = useRef(uploader);
  uploaderRef.current = uploader;

  // Reset all draft fields when switching tickets; preserve unsaved text edits on metadata-only updates.
  useEffect(() => {
    const nextKey = `${ticket.projectId}:${ticket.id}`;
    const nextBody = resolveTicketBody(ticket);
    const nextVerify = ticket.verifyCommand ?? "";
    const prev = syncedRef.current;

    if (prev.key !== nextKey) {
      setTitle(ticket.title);
      setBodyText(nextBody);
      setVerifyCommand(nextVerify);
      setDescMode(nextBody.trim() ? "preview" : "edit");
      setNewCheck("");
      setNewTag("");
    } else {
      setTitle(curr => (curr === prev.title ? ticket.title : curr));
      setBodyText(curr => (curr === prev.body ? nextBody : curr));
      setVerifyCommand(curr => (curr === prev.verifyCommand ? nextVerify : curr));
    }

    syncedRef.current = {
      key: nextKey,
      title: ticket.title,
      body: nextBody,
      verifyCommand: nextVerify,
    };
  }, [ticket.projectId, ticket.id, ticket.updatedAt, ticket.title, ticket.description, ticket.useCase, ticket.verifyCommand]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector(".popup, dialog[open]")) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
          (e.target as HTMLElement).blur();
          return;
        }
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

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
  const bodyDirty = bodyText.trim() !== initialBody.trim();
  const dirty =
    title.trim() !== ticket.title ||
    bodyDirty ||
    verifyCommand.trim() !== (ticket.verifyCommand ?? "");

  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try { await action(); }
    finally { setBusy(false); }
  };

  const saveFields = () => run(async () => {
    const cleanTitle = title.trim();
    const cleanBody = bodyText.trim();
    if (!cleanTitle) throw new Error("标题不能为空");
    if (Array.from(cleanBody).length > DESCRIPTION_LIMIT) {
      throw new Error(`正文描述请控制在 ${DESCRIPTION_LIMIT} 字以内`);
    }
    const nextUseCase = bodyDirty ? deriveUseCaseSummary(cleanBody, cleanTitle) : ticket.useCase;
    const nextBody = bodyDirty ? (cleanBody || nextUseCase) : initialBody;
    const nextVerify = verifyCommand.trim();
    await flow().dispatchCommand({
      type: "ticket.update",
      projectId: ticket.projectId,
      ticketId: ticket.id,
      title: cleanTitle,
      ...(bodyDirty ? { description: cleanBody, useCase: nextUseCase } : {}),
      verifyCommand: nextVerify,
    });
    setTitle(cleanTitle);
    if (bodyDirty) setBodyText(nextBody);
    setVerifyCommand(nextVerify);
    syncedRef.current = {
      key: `${ticket.projectId}:${ticket.id}`,
      title: cleanTitle,
      body: nextBody,
      verifyCommand: nextVerify,
    };
    notice(`${ticket.id} 已保存`);
  });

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
      </div>
      <div className="drawer-header-tools">
        <IconButton label={`删除 ${ticket.id}`} onClick={() => show({
          type: "confirm",
          title: `删除 ${ticket.id}？`,
          accept: "删除单子",
          message: "同时解除其他子单对此单的依赖，保留工作区和聊天。",
          run: async () => {
            await flow().dispatchCommand({ type: "ticket.delete", projectId: ticket.projectId, ticketId: ticket.id });
            onClose();
          },
        })}><Trash2 size={14}/></IconButton>
        <IconButton label="关闭详情" onClick={onClose}><X size={15}/></IconButton>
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
          onChange={e => setTitle(e.target.value)}
          onKeyDown={e => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              if (dirty && !bodyOverLimit) report(saveFields());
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
            placeholder="支持 Markdown（标题、列表、任务清单、代码块、表格等），最多 8000 字；Ctrl+S 快速保存"
            onChange={e => setBodyText(e.target.value)}
            onKeyDown={e => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                if (dirty && !bodyOverLimit) report(saveFields());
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
        <input
          aria-label="验收命令"
          className="drawer-mono-input"
          value={verifyCommand}
          placeholder="例如：npm test 或 vitest run（可选）"
          onChange={e => setVerifyCommand(e.target.value)}
          onKeyDown={e => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              if (dirty && !bodyOverLimit) report(saveFields());
            }
          }}
        />
        {dirty && (
          <div className="drawer-save-bar">
            <span className="drawer-dirty-hint">有未保存的文本修改</span>
            <button type="button" className="secondary" disabled={busy} onClick={() => {
              setTitle(ticket.title);
              setBodyText(initialBody);
              setVerifyCommand(ticket.verifyCommand ?? "");
            }}>还原</button>
            <button type="button" className="primary" disabled={busy || bodyOverLimit} onClick={() => report(saveFields())}>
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
          <span>附件 ({ticket.attachments?.length ?? 0})</span>
          <small>支持点击、拖拽或 Ctrl+V 贴图</small>
        </div>
        <TicketFiles ticket={ticket} editable disabled={busy} uploader={uploader}/>
      </section>

      {(ticket.branch || ticket.linkedTempRef || (ticket.uiVerify && ticket.uiVerify.mode !== "none") || !!ticket.targetPaths?.length) && (
        <section className="drawer-section">
          <div className="drawer-section-head"><span>研发上下文</span></div>
          <div className="drawer-context-list">
            {ticket.branch && (
              <div className="drawer-context-row">
                <GitBranch size={13}/>
                <code>{ticket.branch}</code>
                <IconButton label="复制分支名" onClick={() => copyText(ticket.branch!)}><Copy size={12}/></IconButton>
              </div>
            )}
            {ticket.linkedTempRef && (
              <div className="drawer-context-row">
                <Link2 size={13}/>
                <span>源自 {ticket.linkedTempRef.reporter} 本地临时单 <code>{ticket.linkedTempRef.tempId}</code></span>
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
            onClick={() => report(run(() => setTicketStatus(ticket, "in_progress")))}>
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
  </aside>;
}
