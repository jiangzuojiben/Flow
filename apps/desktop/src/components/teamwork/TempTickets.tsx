import { useState } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { DEFAULT_TEMP_TICKET_KIND } from "@flow/shared";
import type {
  LocalTempTicketRecord, TeamTicketRecord, TicketAgentSpec, TicketEpicRecord, TicketKind, TicketPriority, WorktreeRecord,
} from "@flow/shared";
import { useFlowStore, useTicketScope } from "../../store/useFlowStore";
import { desk, flow, notice, openChat, report, show } from "../../workbench/actions";
import { agentForProject, useBuffers } from "../../workbench/desk";
import { IconButton, Modal } from "../../workbench/ui";
import { AssigneeField } from "./TeamHubDialog";
import { TicketCriteria } from "./TicketSplitDialog";
import { useTicketFiles } from "./TicketAttachments";
import {
  ProjectBadge, resolveTicketKind, TICKET_KIND_KEYS, TICKET_KIND_LABELS, TicketAgentField, TicketKindBadge,
  TicketPersonField, useProjectVerifyCommand, worktreeForProject,
} from "./ticketShared";

const labels = { pending_handoff: "待流转", local_fixing: "本地修复中", done: "已处理" };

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

export function TempTicketDialog({ wt, temp, close }: {
  wt: WorktreeRecord; temp?: LocalTempTicketRecord; close: () => void;
}) {
  const projects = useFlowStore(s => s.snapshot.projects);
  const selfName = useFlowStore(s => s.snapshot.teamHub.self?.name);
  const scope = useTicketScope(s => s.scope);
  const [projectId, setProjectId] = useState(temp?.projectId ?? wt.projectId);
  const [title, setTitle] = useState(temp?.title ?? "");
  const [summary, setSummary] = useState(temp?.summary ?? "");
  const [kind, setKind] = useState<TicketKind>(resolveTicketKind(temp?.kind, DEFAULT_TEMP_TICKET_KIND));
  const [priority, setPriority] = useState<TicketPriority>(temp?.priority ?? "P1");
  const [status, setStatus] = useState<LocalTempTicketRecord["status"]>(temp?.status ?? "pending_handoff");
  const [startLocalFix, setStart] = useState(false);
  const git = projects.find(p => p.id === projectId)?.isGitRepo;
  const { busy, submit, error, dismiss } = useSubmit(close);
  const save = async () => {
    const fields = { projectId, title, summary, kind, priority };
    if (temp) {
      await flow().dispatchCommand({ type: "ticket.temp.update", ...fields, tempTicketId: temp.id, status });
      return;
    }
    const baseWt = worktreeForProject(projectId, wt);
    const { tempTicket, worktree, session } = await flow().dispatchCommand({
      type: "ticket.temp.create", ...fields, baseWorktreeId: baseWt?.id, startLocalFix: Boolean(git && startLocalFix),
      status: status === "done" ? undefined : status, providerId: desk().createDraft(flow().snapshot).providerId,
    });
    if (worktree && session) {
      openChat(worktree.id, session.id);
      useBuffers.getState().setPrompt(session.id, {
        text: `[${tempTicket.id} · ${TICKET_KIND_LABELS[kind]}] ${title}\n${summary}`,
        attachments: [],
      });
    } else notice(tempTicket.id + " 已保存在本机");
  };
  return <Modal title={temp ? "编辑 " + temp.id : "新建临时单"} width={520} close={dismiss}>
    <form className="form-body" onSubmit={e => { e.preventDefault(); void submit(save); }}>
      {!temp && (scope === "all" || projects.length > 1) && (
        <label>所属项目
          <select aria-label="所属项目" value={projectId} onChange={e => {
            const nextId = e.target.value;
            setProjectId(nextId);
            if (!projects.find(p => p.id === nextId)?.isGitRepo) {
              setStart(false);
              if (status === "local_fixing") setStatus("pending_handoff");
            }
          }}>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
      )}
      <label>标题<input required data-autofocus value={title} onChange={e => setTitle(e.target.value)}/></label>
      <label>现象或临时修复说明<textarea required rows={4} value={summary} onChange={e => setSummary(e.target.value)}/></label>
      <div className="form-triple">
        <KindSelect value={kind} change={setKind}/>
        <Priority value={priority} change={setPriority}/>
        <label>{temp ? "本地状态" : "初始状态"}
          <select value={status} onChange={e => setStatus(e.target.value as typeof status)}>
            {Object.entries(labels).filter(([key]) => temp || key !== "done").map(([key, label]) =>
              <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
      </div>
      {!temp && <label className="ticket-check"><input type="checkbox" checked={startLocalFix} disabled={!git}
        onChange={e => { setStart(e.target.checked); setStatus(e.target.checked ? "local_fixing" : "pending_handoff"); }}/>
        立即拉出本地隔离会话先行修复{!git && "（需要 Git 项目）"}</label>}
      <p className="modal-sub">
        仅保存在本机。后续派发正式单时将自动带入所选类别{selfName ? `，默认提单人/验收人为 ${selfName}` : ""}。
      </p>
      {error && <span className="error-text" role="alert">{error}</span>}
      <footer><button className="secondary" type="button" onClick={dismiss}>取消</button>
        <button className="primary" disabled={busy}>{busy ? "保存中…" : temp ? "保存" : "创建临时单"}</button></footer>
    </form>
  </Modal>;
}

function HandoffDialog({ temp, epics, close }: {
  temp: LocalTempTicketRecord; epics: TicketEpicRecord[]; close: () => void;
}) {
  const selfName = useFlowStore(s => s.snapshot.teamHub.self?.name ?? "");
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
  const [useCase, setDescription] = useState(temp.summary);
  const [criteria, setCriteria] = useState<Pick<TeamTicketRecord, "verifyCommand" | "uiVerify"> & { acceptance: string[] }>({ acceptance: [] });
  const { busy, submit, error, dismiss } = useSubmit(close);
  const files = useTicketFiles();
  const publish = async () => {
    const acceptance = criteria.acceptance.map(s => s.trim()).filter(Boolean);
    if (!assignee.trim()) throw new Error("请指定执行人");
    if (!acceptance.length) throw new Error("请填写验收项");
    const { formalTicket } = await flow().dispatchCommand({
      type: "ticket.temp.spawnFormal", projectId: temp.projectId, tempTicketId: temp.id, epicId: epicId || undefined,
      title, kind, priority, useCase, assignee,
      reporter: reporter.trim() || selfName || undefined,
      reviewer: reviewer.trim() || selfName || undefined,
      agentSpec, ...criteria, acceptance, attachments: files.attachments,
      verifyCommand: criteria.verifyCommand?.trim() || defaultVerifyCommand,
    });
    notice(`${formalTicket.id} 已指派给 ${formalTicket.assignee} · ${temp.id} 继续保留`);
  };
  return <Modal title={`关联派发正式单 · ${temp.id}`} width={640} close={dismiss}>
    <form className="form-body handoff-form" onPaste={files.paste} onDrop={files.drop} onDragOver={e => e.preventDefault()}
      onSubmit={e => { e.preventDefault(); if (!files.reading) void submit(publish); }}>
      <p className="handoff-note">将在团队池生成一条平行的正式单挂给指定负责人，当前本地临时单继续保留供你并行开发。</p>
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
        <textarea required rows={3} value={useCase} onChange={e => setDescription(e.target.value)}/>
      </label>
      <TicketCriteria item={criteria} defaultVerifyCommand={defaultVerifyCommand} update={patch => setCriteria({ ...criteria, ...patch })}/>
      {files.picker}
      {error && <span className="error-text" role="alert">{error}</span>}
      <footer>
        <button type="button" className="secondary" onClick={dismiss}>取消</button>
        <button className="primary" disabled={busy || files.reading}>{busy ? "派发中…" : "确认派发"}</button>
      </footer>
    </form>
  </Modal>;
}

export function TempCard({ temp, wt, epics, formal, formalStatus, showProject, reveal }: {
  temp: LocalTempTicketRecord; wt: WorktreeRecord; epics: TicketEpicRecord[];
  formal?: TeamTicketRecord; formalStatus?: string; showProject?: boolean; reveal: () => void;
}) {
  const [dialog, setDialog] = useState<"edit" | "handoff">();
  const { id, projectId, status, linkedFormalTicketId, sessionId, worktreeId } = temp;
  const projectEpics = epics.filter(e => e.projectId === projectId);
  const cleanup = status !== "done" && formal?.status === "done";
  const close = () => setDialog(undefined);
  const update = (status: LocalTempTicketRecord["status"]) =>
    report(flow().dispatchCommand({ type: "ticket.temp.update", tempTicketId: id, projectId, status }));
  const enter = () => {
    const session = flow().snapshot.agentSessions.find(s => s.id === sessionId && s.worktreeId === worktreeId);
    if (!session) return notice("本地修复会话已移除");
    openChat(session.worktreeId, session.id);
  };
  return <article className="ticket-card temp-card" data-cleanup={cleanup}>
    <div className="ticket-row">
      <TicketKindBadge kind={temp.kind} fallback={DEFAULT_TEMP_TICKET_KIND} compact/>
      <span className="ticket-priority" data-priority={temp.priority}>{temp.priority}</span>
      <code>{id}</code>
      {showProject && <ProjectBadge projectId={projectId}/>}
      <strong>{temp.title}</strong>
      <span className="ticket-status" data-status={status}>{labels[status]}</span>
      <span className="spacer"/>
      <IconButton label={"编辑 " + id} onClick={() => setDialog("edit")}><Pencil/></IconButton>
      <IconButton label={"删除 " + id} onClick={() => show({
        type: "confirm", title: `删除 ${id}？`, accept: "删除临时单",
        message: "仅删除本地临时单，保留正式单、工作区和聊天。",
        run: async () => { await flow().dispatchCommand({ type: "ticket.temp.delete", projectId, tempTicketId: id }); },
      })}><Trash2/></IconButton>
    </div>
    <p>{temp.summary}</p>
    {cleanup && <strong className="temp-alert">关联正式单已完成 · 请清理本地临时绕过</strong>}
    <div className="ticket-row">
      {linkedFormalTicketId && <button className="temp-link" disabled={!formal} onClick={reveal}>
        ⇄ 关联正式单 {linkedFormalTicketId}（{formal ? `负责人：${formal.assignee} · ${formalStatus}` : "当前单池未找到"}）
      </button>}
      {temp.branch && <code>{temp.branch}</code>}
      <span className="spacer"/>
      {sessionId && <button className="secondary" onClick={enter}>进入本地修复会话</button>}
      {status === "local_fixing" && <button className="secondary" onClick={() => update("pending_handoff")}>置为待流转</button>}
      {status !== "done" && (!linkedFormalTicketId || !formal) &&
        <button className="primary" onClick={() => setDialog("handoff")}>关联派发正式单</button>}
      {cleanup && <button className="primary" onClick={() => update("done")}>完成并关闭临时单</button>}
    </div>
    {dialog === "edit" && <TempTicketDialog wt={wt} temp={temp} close={close}/>}
    {dialog === "handoff" && <HandoffDialog temp={temp} epics={projectEpics} close={close}/>}
  </article>;
}
