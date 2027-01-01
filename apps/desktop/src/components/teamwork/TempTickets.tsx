import { useState } from "react";
import {
  AlertTriangle, CheckCircle2, Copy, ExternalLink, FolderX, GitBranch, MessageSquare, Pencil, Send, Trash2, Upload,
} from "lucide-react";
import { DEFAULT_TEMP_TICKET_KIND } from "@flow/shared";
import type {
  LocalTempTicketRecord, TeamTicketRecord, TicketAgentSpec, TicketEpicRecord, TicketKind, TicketPriority, WorktreeRecord,
} from "@flow/shared";
import { useFlowStore, useTicketScope } from "../../store/useFlowStore";
import { copyText, desk, fail, flow, notice, openChat, report, show } from "../../workbench/actions";
import { agentForProject, useBuffers } from "../../workbench/desk";
import { IconButton, Modal } from "../../workbench/ui";
import { AssigneeField } from "./TeamHubDialog";
import { TicketCriteria } from "./TicketSplitDialog";
import { DemoAttachmentStrip, evictTicketAttachmentPayloads, useTicketFiles } from "./TicketAttachments";
import {
  ProjectBadge, resolveTicketKind, TICKET_KIND_KEYS, TICKET_KIND_LABELS, TicketAgentField, TicketKindBadge,
  TicketPersonField, useProjectVerifyCommand, worktreeForProject,
} from "./ticketShared";

export const DEMO_STATUS_LABELS: Record<LocalTempTicketRecord["status"], string> = {
  local_fixing: "Demo 开发中",
  pending_handoff: "Demo 已完成 · 待发正式单",
  done: "已发布正式单",
};

const DEMO_STATUS_ORDER: LocalTempTicketRecord["status"][] = ["local_fixing", "pending_handoff", "done"];

export function formatDemoRemoteBranch(temp: Pick<LocalTempTicketRecord, "pushedRemote" | "pushedBranch">): string | undefined {
  const branch = temp.pushedBranch?.trim();
  if (!branch) return undefined;
  const remote = temp.pushedRemote?.trim();
  return remote ? `${remote}/${branch}` : branch;
}

export function resolveDemoDisplayBranch(temp: LocalTempTicketRecord, liveWt?: WorktreeRecord): string | undefined {
  return liveWt?.branch?.trim() || temp.branch?.trim() || temp.pushedBranch?.trim() || undefined;
}

export function isForceableDemoCleanupError(message: string): boolean {
  return /force|未提交|尚未推送|未推送|新提交|未完成的 Git 操作/i.test(message);
}

function Priority({ value, change }: { value: TicketPriority; change: (p: TicketPriority) => void }) {
  return <label>优先级<select value={value} onChange={e => change(e.target.value as TicketPriority)}>
    {["P0", "P1", "P2", "P3"].map(p => <option key={p}>{p}</option>)}
  </select></label>;
}

function KindSelect({ value, change }: { value: TicketKind; change: (k: TicketKind) => void }) {
  return <label>
    <span className="ticket-label-inline">类别 <TicketKindBadge kind={value} compact/></span>
    <select aria-label="类别" className="bitable-kind-select" data-kind={value} value={value}
      onChange={e => change(e.target.value as TicketKind)}>
      {TICKET_KIND_KEYS.map(k => <option key={k} value={k}>{TICKET_KIND_LABELS[k]}</option>)}
    </select>
  </label>;
}

function useSubmit(close: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); close(); }
    catch (err) { setError((err as Error).message); flow().clearError(); }
    finally { setBusy(false); }
  };
  return { busy, submit, error, dismiss: () => { if (!busy) close(); } };
}

function selectFallbackWorktreeIfRemoved(projectId: string, removedWorktreeId?: string) {
  if (!removedWorktreeId || flow().selectedWorktreeId !== removedWorktreeId) return;
  const fallback = flow().snapshot.worktrees.find(
    w => w.projectId === projectId && w.id !== removedWorktreeId && w.status !== "archived" && w.isMainCheckout,
  ) ?? flow().snapshot.worktrees.find(
    w => w.projectId === projectId && w.id !== removedWorktreeId && w.status !== "archived",
  );
  if (fallback) {
    flow().selectWorktree(fallback.id, false, flow().activeNav === "teamwork");
  }
}

export function useDemoCleanup(temp: LocalTempTicketRecord) {
  const [cleaning, setCleaning] = useState(false);
  const [confirmReason, setConfirmReason] = useState<string | null>(null);

  const notifyCleaned = (cleaned: LocalTempTicketRecord) => {
    const remoteRef = formatDemoRemoteBranch(cleaned);
    if (remoteRef) {
      notice(`已清理 ${temp.id} 本地工作区并关闭会话 · 远端分支 ${remoteRef} 已留存待替换`);
    } else {
      notice(`已清理 ${temp.id} 本地工作区并关闭会话`);
    }
  };

  const runCleanup = async () => {
    if (cleaning) return;
    setCleaning(true);
    try {
      const res = await flow().dispatchCommand({
        type: "ticket.temp.cleanup",
        projectId: temp.projectId,
        tempTicketId: temp.id,
        force: false,
      });
      selectFallbackWorktreeIfRemoved(temp.projectId, res.removedWorktreeId);
      notifyCleaned(res.tempTicket);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      flow().clearError();
      if (isForceableDemoCleanupError(message)) {
        setConfirmReason(message);
      } else {
        fail(err);
      }
    } finally {
      setCleaning(false);
    }
  };

  const forceCleanup = async () => {
    const res = await flow().dispatchCommand({
      type: "ticket.temp.cleanup",
      projectId: temp.projectId,
      tempTicketId: temp.id,
      force: true,
    });
    selectFallbackWorktreeIfRemoved(temp.projectId, res.removedWorktreeId);
    notifyCleaned(res.tempTicket);
  };

  return {
    cleaning,
    confirmReason,
    runCleanup,
    forceCleanup,
    clearConfirm: () => setConfirmReason(null),
  };
}

export function DemoPushDialog({ temp, close }: {
  temp: LocalTempTicketRecord; close: () => void;
}) {
  const liveWt = useFlowStore(s =>
    temp.worktreeId ? s.snapshot.worktrees.find(w => w.id === temp.worktreeId && w.status !== "archived") : undefined,
  );
  const localBranch = resolveDemoDisplayBranch(temp, liveWt) ?? "";
  const [remote, setRemote] = useState(temp.pushedRemote ?? "");
  const [targetBranch, setTargetBranch] = useState(temp.pushedBranch ?? localBranch);
  const [autoCommit, setAutoCommit] = useState(true);
  const [commitMessage, setCommitMessage] = useState(
    `demo(${temp.id}): ${temp.title.replace(/\s+/g, " ").trim()}`,
  );
  const { busy, submit, error, dismiss } = useSubmit(close);

  const push = async () => {
    const res = await flow().dispatchCommand({
      type: "ticket.temp.pushBranch",
      projectId: temp.projectId,
      tempTicketId: temp.id,
      remote: remote.trim() || undefined,
      targetBranch: targetBranch.trim() || undefined,
      autoCommit,
      commitMessage: autoCommit ? commitMessage.trim() || undefined : undefined,
    });
    notice(`已推送 Demo 分支 ${res.remote}/${res.branch} 到远端留存`);
  };

  return <Modal title={`推送 Demo 分支到远端 · ${temp.id}`} width={520} close={dismiss}>
    <form className="form-body" onSubmit={e => { e.preventDefault(); void submit(push); }}>
      <p className="handoff-note">
        仅将当前 Demo 隔离分支推送到远端留存供团队检出参考，不会影响项目默认分支，也不会触发分支合入。
      </p>
      <label>当前本地 Demo 分支
        <input readOnly value={localBranch || "未检测到分支"} className="demo-readonly-mono"/>
      </label>
      <div className="form-pair">
        <label>Git 远端（留空使用默认远端）
          <input value={remote} placeholder="origin" onChange={e => setRemote(e.target.value)}/>
        </label>
        <label>远端留存分支名
          <input value={targetBranch} placeholder={localBranch || "flow/demo-..."} onChange={e => setTargetBranch(e.target.value)}/>
        </label>
      </div>
      <label className="ticket-check">
        <input type="checkbox" checked={autoCommit} onChange={e => setAutoCommit(e.target.checked)}/>
        存在未提交改动时自动生成 Demo 快照提交再推送
      </label>
      {autoCommit && (
        <label>自动提交说明
          <input value={commitMessage} onChange={e => setCommitMessage(e.target.value)}/>
        </label>
      )}
      {error && <span className="error-text" role="alert">{error}</span>}
      <footer>
        <button type="button" className="secondary" onClick={dismiss}>取消</button>
        <button className="primary" disabled={busy}>{busy ? "推送中…" : "确认推送到远端"}</button>
      </footer>
    </form>
  </Modal>;
}

export function DemoCleanupConfirmDialog({
  temp,
  reason,
  canPushFirst,
  onPushFirst,
  onConfirm,
  close,
}: {
  temp: LocalTempTicketRecord;
  reason: string;
  canPushFirst: boolean;
  onPushFirst: () => void;
  onConfirm: () => Promise<void>;
  close: () => void;
}) {
  const { busy, submit, error, dismiss } = useSubmit(close);
  const remoteRef = formatDemoRemoteBranch(temp);

  return <Modal title={`存在未推送改动，确认清理 ${temp.id} 本地工作区？`} width={520} close={dismiss}>
    <div className="form-body">
      <div className="demo-cleanup-warning" role="alert">
        <AlertTriangle size={15}/>
        <span>{reason}</span>
      </div>
      <p className="confirm-copy">
        继续强制清理将关闭该 Demo 关联的本地会话并删除本地隔离工作树，未推送到远端的本地改动将无法恢复。
        {remoteRef
          ? ` 已留存的远端分支（${remoteRef}）不会被删除，清理后仍会展示为待替换状态。`
          : " 你也可以先推送 Demo 分支到远端留存后再执行清理。"}
      </p>
      {error && <span className="error-text" role="alert">{error}</span>}
      <footer>
        <button type="button" className="secondary" disabled={busy} onClick={dismiss}>取消</button>
        {canPushFirst && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              dismiss();
              onPushFirst();
            }}
          >
            先推送 Demo 分支
          </button>
        )}
        <button
          type="button"
          className="destructive"
          disabled={busy}
          onClick={() => void submit(onConfirm)}
        >
          {busy ? "清理中…" : "确认放弃未推送改动并清理"}
        </button>
      </footer>
    </div>
  </Modal>;
}

export function TempTicketDialog({ wt, temp, close }: {
  wt: WorktreeRecord; temp?: LocalTempTicketRecord; close: () => void;
}) {
  const projects = useFlowStore(s => s.snapshot.projects);
  const selfName = useFlowStore(s => s.snapshot.teamHub.self?.name);
  const scope = useTicketScope(s => s.scope);
  const initialProjectId = temp?.projectId ?? wt.projectId;
  const initialGit = Boolean(projects.find(p => p.id === initialProjectId)?.isGitRepo);
  const [projectId, setProjectId] = useState(initialProjectId);
  const [title, setTitle] = useState(temp?.title ?? "");
  const [summary, setSummary] = useState(temp?.summary ?? "");
  const [kind, setKind] = useState<TicketKind>(resolveTicketKind(temp?.kind, DEFAULT_TEMP_TICKET_KIND));
  const [priority, setPriority] = useState<TicketPriority>(temp?.priority ?? "P1");
  const [status, setStatus] = useState<LocalTempTicketRecord["status"]>(
    temp?.status ?? (initialGit ? "local_fixing" : "pending_handoff"),
  );
  const [startLocalFix, setStart] = useState(!temp && initialGit);
  const git = Boolean(projects.find(p => p.id === projectId)?.isGitRepo);
  const { busy, submit, error, dismiss } = useSubmit(close);
  const files = useTicketFiles({
    existing: temp?.attachments,
    projectId: temp?.projectId ?? projectId,
    ticketId: temp?.id,
    existingMode: "edit",
    localOnly: true,
    dropLabel: "点击上传、拖放或粘贴 Demo 截图与说明文本",
  });

  const save = async () => {
    const fields = { projectId, title, summary, kind, priority };
    if (temp) {
      await flow().dispatchCommand({
        type: "ticket.temp.update",
        ...fields,
        tempTicketId: temp.id,
        status,
        ...(files.attachments.length ? { addAttachments: files.attachments } : {}),
        ...(files.removedAttachmentIds.length ? { removeAttachmentIds: files.removedAttachmentIds } : {}),
      });
      if (files.removedAttachmentIds.length) {
        evictTicketAttachmentPayloads(temp.projectId, temp.id, files.removedAttachmentIds);
      }
      notice(`${temp.id} Demo 单已更新`);
      return;
    }
    const baseWt = worktreeForProject(projectId, wt);
    const { tempTicket, worktree, session } = await flow().dispatchCommand({
      type: "ticket.temp.create",
      ...fields,
      baseWorktreeId: baseWt?.id,
      startLocalFix: Boolean(git && startLocalFix),
      status: status === "done" ? undefined : status,
      providerId: desk().createDraft(flow().snapshot).providerId,
      ...(files.attachments.length ? { attachments: files.attachments } : {}),
    });
    if (worktree && session) {
      openChat(worktree.id, session.id);
      useBuffers.getState().setPrompt(session.id, {
        text: `[${tempTicket.id} · ${TICKET_KIND_LABELS[kind]}] ${title}\n${summary}`,
        attachments: [],
      });
    } else notice(`${tempTicket.id} Demo 单已保存在本机`);
  };

  return <Modal title={temp ? `编辑 Demo 单 · ${temp.id}` : "新建 Demo 单"} width={560} close={dismiss}>
    <form
      className="form-body"
      onPaste={files.paste}
      onDrop={files.drop}
      onDragOver={e => e.preventDefault()}
      onSubmit={e => { e.preventDefault(); if (!files.reading) void submit(save); }}
    >
      {!temp && (scope === "all" || projects.length > 1) && (
        <label>所属项目
          <select aria-label="所属项目" value={projectId} onChange={e => {
            const nextId = e.target.value;
            const nextGit = Boolean(projects.find(p => p.id === nextId)?.isGitRepo);
            setProjectId(nextId);
            setStart(nextGit);
            setStatus(nextGit ? "local_fixing" : "pending_handoff");
          }}>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
      )}
      <label>标题<input required data-autofocus value={title} onChange={e => setTitle(e.target.value)}/></label>
      <label>Demo 验证目标与说明
        <textarea required rows={4} value={summary} placeholder="记录方案思路、交互效果或验证结论，支持直接粘贴截图补充图文记录…"
          onChange={e => setSummary(e.target.value)}/>
      </label>
      <div className="form-triple">
        <KindSelect value={kind} change={setKind}/>
        <Priority value={priority} change={setPriority}/>
        <label>{temp ? "Demo 状态" : "初始状态"}
          <select aria-label={temp ? "Demo 状态" : "初始状态"} value={status} onChange={e => setStatus(e.target.value as typeof status)}>
            {DEMO_STATUS_ORDER.filter(key => temp || key !== "done").map(key =>
              <option key={key} value={key}>{DEMO_STATUS_LABELS[key]}</option>)}
          </select>
        </label>
      </div>
      {!temp && <label className="ticket-check">
        <input
          type="checkbox"
          checked={startLocalFix}
          disabled={!git}
          onChange={e => {
            setStart(e.target.checked);
            setStatus(e.target.checked ? "local_fixing" : "pending_handoff");
          }}
        />
        在本地隔离分支开启 Demo 会话先行验证{!git && "（需要 Git 项目）"}
      </label>}
      <div className="demo-attachments-field">
        <span className="demo-field-label">Demo 图文附件</span>
        {files.picker}
      </div>
      <p className="modal-sub">
        Demo 单仅保存在本机，推荐先在本地隔离分支制作 Demo 并补充图文截图，按需推送分支留存远端，标记完成后再顺序发布正式单
        {selfName ? `（默认提单人/验收人：${selfName}）` : ""}。
      </p>
      {error && <span className="error-text" role="alert">{error}</span>}
      <footer>
        <button className="secondary" type="button" onClick={dismiss}>取消</button>
        <button className="primary" disabled={busy || files.reading}>{busy ? "保存中…" : temp ? "保存" : "创建 Demo 单"}</button>
      </footer>
    </form>
  </Modal>;
}

export function PublishFormalDialog({ temp, epics, close, onPublished }: {
  temp: LocalTempTicketRecord;
  epics: TicketEpicRecord[];
  close: () => void;
  onPublished?: (formal: TeamTicketRecord) => void;
}) {
  const selfName = useFlowStore(s => s.snapshot.teamHub.self?.name ?? "");
  const liveWt = useFlowStore(s =>
    temp.worktreeId ? s.snapshot.worktrees.find(w => w.id === temp.worktreeId && w.status !== "archived") : undefined,
  );
  const remoteRef = formatDemoRemoteBranch(temp);
  const localBranch = resolveDemoDisplayBranch(temp, liveWt);
  const demoBranchValue = remoteRef ?? localBranch ?? "";
  const copyBranchTarget = temp.pushedBranch?.trim() || localBranch || "";
  const defaultUseCase = Array.from(temp.summary.trim()).slice(0, 200).join("");

  const [epicId, setEpic] = useState("");
  const [assignee, setOwner] = useState("");
  const [reporter, setReporter] = useState(selfName);
  const [reviewer, setReviewer] = useState(selfName);
  const [title, setTitle] = useState(temp.title);
  const [kind, setKind] = useState<TicketKind>(resolveTicketKind(temp.kind, DEFAULT_TEMP_TICKET_KIND));
  const [priority, setPriority] = useState(temp.priority);
  const [selectedAgent, setSelectedAgent] = useState<TicketAgentSpec | undefined>();
  const agentSpec = useFlowStore(s => agentForProject(s.snapshot, temp.projectId, selectedAgent));
  const defaultVerifyCommand = useProjectVerifyCommand(temp.projectId);
  const [useCase, setUseCase] = useState(defaultUseCase);
  const [description, setDescription] = useState(temp.summary);
  const [criteria, setCriteria] = useState<Pick<TeamTicketRecord, "verifyCommand" | "uiVerify"> & { acceptance: string[] }>({ acceptance: [] });
  const { busy, submit, error, dismiss } = useSubmit(close);
  const files = useTicketFiles({
    existing: temp.attachments,
    projectId: temp.projectId,
    ticketId: temp.id,
    existingMode: "inherit",
    dropLabel: "点击补充上传、拖放或粘贴更多截图与日志",
  });

  const publish = async () => {
    const acceptance = criteria.acceptance.map(s => s.trim()).filter(Boolean);
    if (!assignee.trim()) throw new Error("请指定执行人");
    if (!acceptance.length) throw new Error("请填写验收项");
    const { formalTicket } = await flow().dispatchCommand({
      type: "ticket.temp.spawnFormal",
      projectId: temp.projectId,
      tempTicketId: temp.id,
      epicId: epicId || undefined,
      title,
      kind,
      priority,
      useCase,
      description: description.trim() || undefined,
      assignee,
      reporter: reporter.trim() || selfName || undefined,
      reviewer: reviewer.trim() || selfName || undefined,
      agentSpec,
      ...criteria,
      acceptance,
      ...(temp.attachments?.length ? { inheritAttachmentIds: files.keptExistingIds } : {}),
      ...(files.attachments.length ? { attachments: files.attachments } : {}),
      verifyCommand: criteria.verifyCommand?.trim() || defaultVerifyCommand,
    });
    notice(`${formalTicket.id} 已顺序发布并指派给 ${formalTicket.assignee} · ${temp.id} 已标记为已发布正式单`);
    onPublished?.(formalTicket);
  };

  return <Modal title={`发布正式单 · ${temp.id}`} width={660} close={dismiss}>
    <form className="form-body handoff-form" onPaste={files.paste} onDrop={files.drop} onDragOver={e => e.preventDefault()}
      onSubmit={e => { e.preventDefault(); if (!files.reading) void submit(publish); }}>
      <p className="handoff-note">
        基于已完成的 Demo 单顺序发布正式单，自动带出 Demo 分支号、说明文字与继承图文附件，供正式单执行人参考复现与重写实现。
      </p>
      <div className="demo-publish-origin">
        <label>
          <span className="ticket-label-inline">
            Demo 分支号
            {remoteRef ? (
              <span className="demo-branch-pill is-retained">
                {temp.cleanedUpAt ? "已留存远端 · 待替换" : "已留存远端"}
              </span>
            ) : localBranch ? (
              <span className="demo-branch-pill is-local">仅本地分支</span>
            ) : (
              <span className="demo-branch-pill is-none">未关联分支</span>
            )}
          </span>
          <div className="demo-branch-input-row">
            <input
              readOnly
              aria-label="Demo 分支号"
              className="demo-readonly-mono"
              value={demoBranchValue || "未关联独立分支"}
            />
            {copyBranchTarget && (
              <button
                type="button"
                className="secondary demo-copy-btn"
                aria-label="复制 Demo 分支号"
                onClick={() => copyText(copyBranchTarget)}
              >
                <Copy size={12}/>复制
              </button>
            )}
          </div>
        </label>
        {!remoteRef && localBranch && (
          <small className="modal-sub">该 Demo 分支尚未推送到远端，建议推送远端留存方便其他成员检出参考。</small>
        )}
      </div>
      <div className="form-pair">
        <label>执行人（挂给具体的人）<AssigneeField value={assignee} onChange={setOwner}/></label>
        <label>归属母单<select value={epicId} onChange={e => setEpic(e.target.value)}>
          <option value="">自动归入「缺陷与协作流转」</option>
          {epics.map(epic => <option key={epic.id} value={epic.id}>{epic.id} · {epic.title}</option>)}
        </select></label>
      </div>
      <div className="form-pair">
        <label>提单人<TicketPersonField label="提单人" value={reporter} onChange={setReporter} disabled={busy}/></label>
        <label>验收人<TicketPersonField label="验收人" value={reviewer} onChange={setReviewer} disabled={busy}/></label>
      </div>
      <div className="form-triple handoff-title-triple">
        <label>正式单标题<input required value={title} onChange={e => setTitle(e.target.value)}/></label>
        <KindSelect value={kind} change={setKind}/>
        <Priority value={priority} change={setPriority}/>
      </div>
      <label>执行智能体 / 模型（可选）
        <TicketAgentField projectId={temp.projectId} value={agentSpec} onChange={setSelectedAgent} disabled={busy}/>
      </label>
      <label>简短描述 · {Array.from(useCase).length}/200
        <textarea required rows={2} value={useCase} onChange={e => setUseCase(e.target.value)}/>
      </label>
      <label>Demo 说明文字（同步至正式单正文）
        <textarea rows={2} value={description} onChange={e => setDescription(e.target.value)}/>
      </label>
      <TicketCriteria item={criteria} defaultVerifyCommand={defaultVerifyCommand} update={patch => setCriteria({ ...criteria, ...patch })}/>
      {files.picker}
      {error && <span className="error-text" role="alert">{error}</span>}
      <footer>
        <button type="button" className="secondary" onClick={dismiss}>取消</button>
        <button className="primary" disabled={busy || files.reading}>{busy ? "发布中…" : "确认发布正式单"}</button>
      </footer>
    </form>
  </Modal>;
}

export function TempCard({ temp, wt, epics, formal, formalStatus, showProject, reveal }: {
  temp: LocalTempTicketRecord; wt: WorktreeRecord; epics: TicketEpicRecord[];
  formal?: TeamTicketRecord; formalStatus?: string; showProject?: boolean; reveal: () => void;
}) {
  const [dialog, setDialog] = useState<"edit" | "publish" | "push">();
  const { id, projectId, status, linkedFormalTicketId, sessionId, worktreeId } = temp;
  const project = useFlowStore(s => s.snapshot.projects.find(p => p.id === projectId));
  const liveWt = useFlowStore(s =>
    worktreeId ? s.snapshot.worktrees.find(w => w.id === worktreeId && w.status !== "archived") : undefined,
  );
  const liveSession = useFlowStore(s =>
    sessionId ? s.snapshot.agentSessions.find(sess => sess.id === sessionId && (!worktreeId || sess.worktreeId === worktreeId)) : undefined,
  );
  const projectEpics = epics.filter(e => e.projectId === projectId);
  const cleanup = useDemoCleanup(temp);

  const remoteRef = formatDemoRemoteBranch(temp);
  const displayBranch = resolveDemoDisplayBranch(temp, liveWt);
  const isCleaned = Boolean(temp.cleanedUpAt) || (!liveWt && !liveSession && Boolean(remoteRef || temp.branch));
  const canPushBranch = Boolean(project?.isGitRepo && liveWt && !liveWt.isMainCheckout);
  const canCleanup = Boolean((liveWt && !liveWt.isMainCheckout) || liveSession);
  const hasPublishedFormal = status === "done" || Boolean(linkedFormalTicketId);

  const close = () => setDialog(undefined);
  const update = (nextStatus: LocalTempTicketRecord["status"], tip?: string) =>
    report(flow().dispatchCommand({ type: "ticket.temp.update", tempTicketId: id, projectId, status: nextStatus }).then(() => {
      if (tip) notice(tip);
    }));

  const enter = () => {
    if (!liveSession) return notice("Demo 本地会话已关闭");
    openChat(liveSession.worktreeId, liveSession.id);
  };

  return <article className="ticket-card temp-card demo-card" data-status={status}>
    <div className="ticket-row">
      <TicketKindBadge kind={temp.kind} fallback={DEFAULT_TEMP_TICKET_KIND} compact/>
      <span className="ticket-priority" data-priority={temp.priority}>{temp.priority}</span>
      <code>{id}</code>
      {showProject && <ProjectBadge projectId={projectId}/>}
      <strong>{temp.title}</strong>
      <span className="ticket-status" data-status={status}>{DEMO_STATUS_LABELS[status]}</span>
      <span className="spacer"/>
      <IconButton label={"编辑 Demo 单 " + id} onClick={() => setDialog("edit")}><Pencil/></IconButton>
      <IconButton label={"删除 Demo 单 " + id} onClick={() => show({
        type: "confirm", title: `删除 Demo 单 ${id}？`, accept: "删除 Demo 单",
        message: "仅删除本地 Demo 单记录，保留已发布的正式单、远端留存分支与工作区。",
        run: async () => { await flow().dispatchCommand({ type: "ticket.temp.delete", projectId, tempTicketId: id }); },
      })}><Trash2/></IconButton>
    </div>

    <p>{temp.summary}</p>

    <DemoAttachmentStrip projectId={projectId} ticketId={id} attachments={temp.attachments}/>

    {(remoteRef || displayBranch || temp.cleanedUpAt) && (
      <div className="demo-branch-bar">
        {remoteRef ? (
          <>
            <span className="demo-branch-pill is-retained">
              <GitBranch size={11}/>
              {isCleaned ? "已留存远端分支 · 待替换" : "已留存远端分支"}
            </span>
            <code className="demo-branch-code" title={remoteRef}>{remoteRef}</code>
            {temp.pushedCommit && (
              <code className="demo-commit-sha" title={`远端留存提交 ${temp.pushedCommit}`}>
                {temp.pushedCommit.slice(0, 7)}
              </code>
            )}
            <button
              type="button"
              className="demo-copy-btn"
              aria-label="复制远端 Demo 分支"
              title={`复制分支名 ${temp.pushedBranch}`}
              onClick={() => copyText(temp.pushedBranch!)}
            >
              <Copy size={11}/>复制分支
            </button>
            {isCleaned && <span className="demo-cleaned-badge">本地工作区已清理</span>}
          </>
        ) : displayBranch ? (
          <>
            <span className="demo-branch-pill is-local">
              <GitBranch size={11}/>
              {isCleaned ? "原本地 Demo 分支" : "本地 Demo 分支（未推送远端）"}
            </span>
            <code className="demo-branch-code" title={displayBranch}>{displayBranch}</code>
            <button
              type="button"
              className="demo-copy-btn"
              aria-label="复制 Demo 分支"
              title={`复制分支名 ${displayBranch}`}
              onClick={() => copyText(displayBranch)}
            >
              <Copy size={11}/>复制分支
            </button>
            {isCleaned && <span className="demo-cleaned-badge">本地工作区已清理</span>}
          </>
        ) : (
          <span className="demo-cleaned-badge">本地工作区已清理</span>
        )}
      </div>
    )}

    {hasPublishedFormal && linkedFormalTicketId && (
      <div className="demo-published-row">
        <CheckCircle2 size={13}/>
        <span>
          已发布正式单 <code>{linkedFormalTicketId}</code>
          {formal ? `（负责人：${formal.assignee} · ${formalStatus}）` : "（当前单池未找到）"}
        </span>
        <span className="spacer"/>
        <button type="button" className="temp-link" disabled={!formal} onClick={reveal}>
          <ExternalLink size={11}/>定位正式单
        </button>
      </div>
    )}

    <div className="ticket-row demo-actions-row">
      {canPushBranch && (
        <button
          type="button"
          className="secondary demo-action-btn"
          title="将 Demo 隔离分支推送到远端留存供参考，不会触发分支合入"
          onClick={() => setDialog("push")}
        >
          <Upload size={12}/>推送 Demo 分支到远端
        </button>
      )}
      {canCleanup && (
        <button
          type="button"
          className="secondary demo-action-btn"
          disabled={cleanup.cleaning}
          title="关闭该 Demo 关联的本地会话并删除本地隔离工作树"
          onClick={() => void cleanup.runCleanup()}
        >
          <FolderX size={12}/>{cleanup.cleaning ? "清理中…" : "清理本地工作区并关闭会话"}
        </button>
      )}
      <span className="spacer"/>
      {liveSession && (
        <button type="button" className="secondary demo-action-btn" onClick={enter}>
          <MessageSquare size={12}/>进入 Demo 会话
        </button>
      )}
      {status === "local_fixing" && (
        <>
          <button
            type="button"
            className="primary demo-action-btn"
            onClick={() => update("pending_handoff", `${id} 已标记完成，可顺序发布正式单`)}
          >
            <CheckCircle2 size={12}/>完成 Demo
          </button>
          <button
            type="button"
            className="secondary demo-action-btn"
            disabled
            title="请先点击「完成 Demo」标记完成后，再顺序发布正式单"
          >
            <Send size={12}/>发布正式单
          </button>
        </>
      )}
      {status === "pending_handoff" && (
        <>
          <button
            type="button"
            className="secondary demo-action-btn"
            onClick={() => update("local_fixing", `${id} 已恢复为 Demo 开发中`)}
          >
            继续 Demo 开发
          </button>
          <button
            type="button"
            className="primary demo-action-btn"
            onClick={() => setDialog("publish")}
          >
            <Send size={12}/>发布正式单
          </button>
        </>
      )}
      {status === "done" && !formal && !linkedFormalTicketId && (
        <button
          type="button"
          className="secondary demo-action-btn"
          onClick={() => update("pending_handoff")}
        >
          恢复待发正式单
        </button>
      )}
    </div>

    {dialog === "edit" && <TempTicketDialog wt={wt} temp={temp} close={close}/>}
    {dialog === "push" && <DemoPushDialog temp={temp} close={close}/>}
    {dialog === "publish" && <PublishFormalDialog temp={temp} epics={projectEpics} close={close}/>}
    {cleanup.confirmReason && (
      <DemoCleanupConfirmDialog
        temp={temp}
        reason={cleanup.confirmReason}
        canPushFirst={canPushBranch}
        onPushFirst={() => setDialog("push")}
        onConfirm={cleanup.forceCleanup}
        close={cleanup.clearConfirm}
      />
    )}
  </article>;
}
