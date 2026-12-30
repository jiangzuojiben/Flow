import { useState } from "react";
import { DEFAULT_FORMAL_TICKET_KIND } from "@flow/shared";
import type {
  TeamTicketRecord, TicketAgentSpec, TicketKind, TicketPriority, TicketUiVerifySlot, WorktreeRecord,
} from "@flow/shared";
import { useFlowStore, type TicketScope } from "../../store/useFlowStore";
import { flow, notice } from "../../workbench/actions";
import { agentForProject } from "../../workbench/desk";
import { Modal } from "../../workbench/ui";
import { AssigneeField } from "./TeamHubDialog";
import { useTicketFiles } from "./TicketAttachments";
import { TicketCriteria } from "./TicketSplitDialog";
import {
  parseTagsInput, PRIORITIES, TICKET_KIND_KEYS, TICKET_KIND_LABELS, TicketAgentField, TicketKindBadge,
  TicketPersonField, useProjectVerifyCommand,
} from "./ticketShared";

export interface QuickTicketSeed {
  projectId?: string;
  epicId?: string;
  title?: string;
  kind?: TicketKind;
  priority?: TicketPriority;
  assignee?: string;
  reporter?: string;
  reviewer?: string;
  tags?: string[];
  agentSpec?: TicketAgentSpec;
}

export function QuickTicketDialog({
  wt,
  scope,
  seed,
  close,
  onCreated,
}: {
  wt: WorktreeRecord;
  scope: TicketScope;
  seed?: QuickTicketSeed;
  close: () => void;
  onCreated?: (ticket: TeamTicketRecord) => void;
}) {
  const snap = useFlowStore(s => s.snapshot);
  const paired = snap.teamHub.paired;
  const selfName = snap.teamHub.self?.name ?? "";
  const defaultAssignee = seed?.assignee ?? selfName;

  const [projectId, setProjectId] = useState(seed?.projectId ?? wt.projectId);
  const defaultVerifyCommand = useProjectVerifyCommand(projectId);
  const projectEpics = snap.ticketEpics
    .filter(e => e.projectId === projectId)
    .toSorted((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }));

  const [epicId, setEpicId] = useState(
    seed?.epicId && projectEpics.some(e => e.id === seed.epicId) ? seed.epicId : (projectEpics[0]?.id ?? "")
  );
  const [epicTitle, setEpicTitle] = useState("");
  const [epicSummary, setEpicSummary] = useState("");
  const [title, setTitle] = useState(seed?.title ?? "");
  const [kind, setKind] = useState<TicketKind>(seed?.kind ?? DEFAULT_FORMAL_TICKET_KIND);
  const [priority, setPriority] = useState<TicketPriority>(seed?.priority ?? "P1");
  const [assignee, setAssignee] = useState(defaultAssignee);
  const [reporter, setReporter] = useState(seed?.reporter ?? selfName);
  const [reviewer, setReviewer] = useState(seed?.reviewer ?? selfName);
  const [tagsText, setTagsText] = useState(seed?.tags?.join(" ") ?? "");
  const [selectedAgent, setSelectedAgent] = useState(seed?.agentSpec);
  const agentSpec = agentForProject(snap, projectId, selectedAgent);
  const [useCase, setUseCase] = useState("");
  const [dependsOn, setDependsOn] = useState<string[]>([]);
  const [criteria, setCriteria] = useState<{
    acceptance: string[];
    verifyCommand?: string;
    uiVerify?: TicketUiVerifySlot;
  }>({ acceptance: ["完成功能实现并通过验收"] });

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const files = useTicketFiles();

  const epicSiblings = epicId
    ? snap.teamTickets
        .filter(t => t.projectId === projectId && t.epicId === epicId)
        .toSorted((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }))
    : [];

  const handleProjectChange = (nextProjectId: string) => {
    setProjectId(nextProjectId);
    setSelectedAgent(agentForProject(snap, nextProjectId, agentSpec));
    setError("");
    const nextEpics = snap.ticketEpics
      .filter(e => e.projectId === nextProjectId)
      .toSorted((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }));
    setEpicId(nextEpics[0]?.id ?? "");
    setDependsOn([]);
  };

  const handleEpicChange = (nextEpicId: string) => {
    setEpicId(nextEpicId);
    setDependsOn([]);
  };

  const submit = async () => {
    if (busy || files.reading) return;
    setBusy(true);
    setError("");
    try {
      const cleanTitle = title.trim();
      if (!cleanTitle) throw new Error("请填写单子标题");
      const finalUseCase = (useCase.trim() || cleanTitle).slice(0, 200);
      const acceptance = criteria.acceptance.map(line => line.trim()).filter(Boolean);
      const finalAcceptance = acceptance.length ? acceptance : ["完成功能实现并通过验收"];
      if (paired && !(assignee.trim() || snap.teamHub.self?.name)) {
        throw new Error("请指定负责人");
      }
      const tags = parseTagsInput(tagsText);
      const { ticket } = await flow().dispatchCommand({
        type: "ticket.create",
        projectId,
        epicId: epicId || undefined,
        epicTitle: !epicId ? (epicTitle.trim() || undefined) : undefined,
        epicSummary: !epicId ? (epicSummary.trim() || undefined) : undefined,
        title: cleanTitle,
        kind,
        priority,
        useCase: finalUseCase,
        tags: tags.length ? tags : undefined,
        assignee: assignee.trim() || undefined,
        reporter: reporter.trim() || selfName || undefined,
        reviewer: reviewer.trim() || selfName || undefined,
        agentSpec,
        dependsOn: epicId ? dependsOn : [],
        acceptance: finalAcceptance,
        verifyCommand: criteria.verifyCommand?.trim() || defaultVerifyCommand,
        uiVerify: criteria.uiVerify,
        attachments: files.attachments,
      });
      notice(`已新建正式单 ${ticket.id}`);
      onCreated?.(ticket);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      flow().clearError();
    } finally {
      setBusy(false);
    }
  };

  return <Modal title="新建正式单" width={640} close={() => { if (!busy) close(); }}>
    <form className="form-body handoff-form" onPaste={files.paste} onDrop={files.drop}
      onDragOver={e => e.preventDefault()}
      onSubmit={e => { e.preventDefault(); void submit(); }}>
      {(scope === "all" || snap.projects.length > 1) && (
        <label>所属项目
          <select aria-label="所属项目" disabled={busy} value={projectId} onChange={e => handleProjectChange(e.target.value)}>
            {snap.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
      )}

      <div className="form-pair">
        <label>归属母单
          <select aria-label="归属母单" value={epicId} onChange={e => handleEpicChange(e.target.value)}>
            <option value="">+ 自动新建母单</option>
            {projectEpics.map(e => <option key={e.id} value={e.id}>{e.id} · {e.title}</option>)}
          </select>
        </label>
        <label>负责人
          <AssigneeField required={paired} value={assignee} onChange={setAssignee}/>
        </label>
      </div>

      <div className="form-pair">
        <label>提单人
          <TicketPersonField label="提单人" value={reporter} onChange={setReporter} disabled={busy}/>
        </label>
        <label>验收人
          <TicketPersonField label="验收人" value={reviewer} onChange={setReviewer} disabled={busy}/>
        </label>
      </div>

      {!epicId && (
        <div className="form-pair">
          <label>新母单标题（可选）
            <input value={epicTitle} placeholder="留空则默认同单子标题" onChange={e => setEpicTitle(e.target.value)}/>
          </label>
          <label>母单总目标（可选）
            <input value={epicSummary} placeholder="留空则默认同用例描述" onChange={e => setEpicSummary(e.target.value)}/>
          </label>
        </div>
      )}

      <div className="form-triple handoff-title-triple">
        <label>单子标题
          <input required data-autofocus value={title} placeholder="简明描述要交付的功能或修复"
            onChange={e => setTitle(e.target.value)}/>
        </label>
        <label>
          <span className="ticket-label-inline">类别 <TicketKindBadge kind={kind} compact/></span>
          <select aria-label="类别" className="bitable-kind-select" data-kind={kind} value={kind}
            onChange={e => setKind(e.target.value as TicketKind)}>
            {TICKET_KIND_KEYS.map(k => <option key={k} value={k}>{TICKET_KIND_LABELS[k]}</option>)}
          </select>
        </label>
        <label>优先级
          <select value={priority} onChange={e => setPriority(e.target.value as TicketPriority)}>
            {PRIORITIES.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
      </div>

      <label>标签（可选，空格或逗号分隔）
        <input value={tagsText} placeholder="如 前端、看板、体验" onChange={e => setTagsText(e.target.value)}/>
      </label>

      <label>执行智能体 / 模型（可选，认领开工时自动使用）
        <TicketAgentField projectId={projectId} value={agentSpec} onChange={setSelectedAgent} disabled={busy}/>
      </label>

      <label>用例描述 · {Array.from(useCase).length}/200（留空默认同标题）
        <textarea rows={2} maxLength={200} value={useCase}
          placeholder="一句话描述触发条件与预期结果…"
          onChange={e => setUseCase(e.target.value)}/>
      </label>

      {epicSiblings.length > 0 && (
        <div className="ticket-stack">
          <span className="drawer-field-label">同母单前置依赖（可选）</span>
          <div className="ticket-row ticket-deps">
            {epicSiblings.map(s => {
              const active = dependsOn.includes(s.id);
              return <button type="button" key={s.id} aria-pressed={active} title={s.title}
                onClick={() => setDependsOn(prev => active ? prev.filter(x => x !== s.id) : [...prev, s.id])}>
                {s.id} · {s.title.slice(0, 14)}
              </button>;
            })}
          </div>
        </div>
      )}

      <TicketCriteria item={criteria} defaultVerifyCommand={defaultVerifyCommand} update={patch => setCriteria({ ...criteria, ...patch })}/>
      {files.picker}
      {error && <span className="error-text" role="alert">{error}</span>}
      <footer>
        <span className="spacer"/>
        <button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className="primary" disabled={busy || files.reading || !title.trim()}>
          {busy ? "创建中…" : "创建正式单"}
        </button>
      </footer>
    </form>
  </Modal>;
}
