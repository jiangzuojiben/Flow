import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Plus, Trash2 } from "lucide-react";
import { DEFAULT_FORMAL_TICKET_KIND } from "@flow/shared";
import type {
  AgentProviderId, TicketKind, TicketPriority, TicketSplitDraftItem, TicketSplitProposal, TicketUiVerifyMode,
} from "@flow/shared";
import { useFlowStore, useTicketScope } from "../../store/useFlowStore";
import { desk, flow, notice, show, type Overlay } from "../../workbench/actions";
import { agentForProject } from "../../workbench/desk";
import { providerNames } from "../../workbench/tabs";
import { IconButton, Modal } from "../../workbench/ui";
import { AssigneeField } from "./TeamHubDialog";
import { openDispatchDraft } from "./dispatchDesk";
import { splitDispatch } from "./dispatchPlan";
import {
  resolveTicketKind, TICKET_KIND_KEYS, TICKET_KIND_LABELS, TicketAgentField, TicketKindBadge,
  TicketPersonField, useProjectVerifyCommand, worktreeForProject,
} from "./ticketShared";

const modes = {
  none: "无需面板对比", split_preview: "分屏页面预览对比", diff_panel: "代码差异面板对比",
};

function DraftCard({ projectId, defaultVerifyCommand, item, siblings, update, remove }: {
  projectId: string; defaultVerifyCommand?: string; item: TicketSplitDraftItem; siblings: TicketSplitDraftItem[];
  update: (patch: Partial<TicketSplitDraftItem>) => void; remove: () => void;
}) {
  const { tempKey, dependsOn } = item;
  const paired = useFlowStore(s => s.snapshot.teamHub.paired);
  const selfName = useFlowStore(s => s.snapshot.teamHub.self?.name ?? "");
  const resolvedKind = resolveTicketKind(item.kind);
  return <section className="ticket-draft" aria-label={tempKey}>
    <div className="ticket-row">
      <strong>{tempKey}</strong>
      <span className="ticket-kind-picker" title={`切换 ${tempKey} 类别`}>
        <TicketKindBadge kind={resolvedKind} compact/>
        <select
          aria-label={`${tempKey} 类别`}
          value={resolvedKind}
          onChange={e => update({ kind: e.target.value as TicketKind })}
        >
          {TICKET_KIND_KEYS.map(k => <option key={k} value={k}>{TICKET_KIND_LABELS[k]}</option>)}
        </select>
      </span>
      <select aria-label="优先级" className="ticket-priority" data-priority={item.priority} value={item.priority}
        onChange={e => update({ priority: e.target.value as TicketPriority })}>
        {["P0", "P1", "P2", "P3"].map(p => <option key={p}>{p}</option>)}
      </select>
      <input required aria-label="子单标题" placeholder="子单标题" value={item.title} onChange={e => update({ title: e.target.value })}/>
      <AssigneeField required={paired} value={item.assignee} onChange={assignee => update({ assignee })}/>
      <IconButton label={`删除 ${tempKey}`} onClick={remove}><Trash2/></IconButton>
    </div>
    <div className="form-pair ticket-people-pair">
      <label className="ticket-inline-person-label">
        <span>提单人</span>
        <TicketPersonField
          label={`${tempKey} 提单人`}
          value={item.reporter ?? selfName}
          placeholder={selfName ? `默认 ${selfName}` : "默认当前用户"}
          onChange={reporter => update({ reporter: reporter || undefined })}
        />
      </label>
      <label className="ticket-inline-person-label">
        <span>验收人</span>
        <TicketPersonField
          label={`${tempKey} 验收人`}
          value={item.reviewer ?? item.reporter ?? selfName}
          placeholder={selfName ? `默认 ${selfName}` : "默认当前用户"}
          onChange={reviewer => update({ reviewer: reviewer || undefined })}
        />
      </label>
    </div>
    <textarea required aria-label="用例" rows={1} placeholder="一句话描述触发条件与预期结果" value={item.useCase}
      onChange={e => update({ useCase: e.target.value })}/>
    <div className="ticket-row ticket-agent-row">
      <span className="ticket-agent-label">执行指派</span>
      <TicketAgentField projectId={projectId} compact value={item.agentSpec} onChange={agentSpec => update({ agentSpec })}/>
    </div>
    {siblings.length > 1 && <div className="ticket-row ticket-deps">
      前置
      {siblings.filter(t => t !== item).map(t => {
        const key = t.tempKey;
        const selected = dependsOn.includes(key);
        return <button type="button" key={key} title={t.title} aria-pressed={selected}
          onClick={() => update({ dependsOn: selected ? dependsOn.filter(id => id !== key) : [...dependsOn, key] })}>
          {key}
        </button>;
      })}
    </div>}
    <TicketCriteria item={item} defaultVerifyCommand={defaultVerifyCommand} update={update}/>
    {!!item.targetPaths?.length && <small className="modal-sub">{item.targetPaths.join(" · ")}</small>}
  </section>;
}

type Criteria = Pick<TicketSplitDraftItem, "acceptance" | "verifyCommand" | "uiVerify">;
export function TicketCriteria({ item, defaultVerifyCommand, update }: {
  item: Criteria; defaultVerifyCommand?: string; update: (patch: Partial<Criteria>) => void;
}) {
  const { uiVerify } = item;
  const mode = uiVerify?.mode ?? "none";
  return <>
    <div className="form-pair">
      <textarea rows={3} required aria-label="验收项" value={item.acceptance.join("\n")} placeholder="验收项，每行一条"
        onChange={e => update({ acceptance: e.target.value.split("\n") })}/>
      <div className="ticket-stack">
        <textarea aria-label="验收命令" rows={1} spellCheck={false} value={item.verifyCommand ?? defaultVerifyCommand ?? ""}
          placeholder={defaultVerifyCommand ? `留空使用 ${defaultVerifyCommand}` : "验收命令（可选）"}
          onChange={e => update({ verifyCommand: e.target.value })}/>
        <select aria-label="面板对比方式" value={mode} onChange={e => {
          const mode = e.target.value as TicketUiVerifyMode;
          update({ uiVerify: mode === "none" ? { mode } : { ...uiVerify, mode } });
        }}>
          {Object.entries(modes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div>
    </div>
    {mode !== "none" && <div className="form-pair">
      <input type="url" aria-label="预览地址" value={uiVerify?.targetUrl ?? ""} placeholder="预览地址（可选）"
        onChange={e => update({ uiVerify: { ...uiVerify, mode, targetUrl: e.target.value } })}/>
      <input aria-label="对比关注点" value={uiVerify?.baselineNote ?? ""} placeholder="一句话描述对比关注点"
        onChange={e => update({ uiVerify: { ...uiVerify, mode, baselineNote: e.target.value } })}/>
    </div>}
  </>;
}

export function TicketSplitDialog({
  wt, sessionId, initialPrompt, providerId, model, initialDraft,
}: Extract<Overlay, { type: "ticketSplit" }>) {
  const snap = useFlowStore(s => s.snapshot);
  const { projects, installedAgents: agents } = snap;
  const selfName = snap.teamHub.self?.name?.trim() ?? "";
  const scope = useTicketScope(s => s.scope);
  const [projectId, setProjectId] = useState(wt.projectId);
  const targetWt = worktreeForProject(projectId, wt);
  const defaultVerifyCommand = useProjectVerifyCommand(projectId);
  const [prompt, setPrompt] = useState(initialPrompt ?? "");
  const hydrateProposal = (proposal: TicketSplitProposal): TicketSplitProposal => ({
    ...proposal,
    tickets: proposal.tickets.map(t => ({
      ...t,
      kind: resolveTicketKind(t.kind),
      reporter: t.reporter?.trim() || selfName || undefined,
      reviewer: t.reviewer?.trim() || t.reporter?.trim() || selfName || undefined,
    })),
  });
  const [draft, setDraft] = useState<TicketSplitProposal>(() =>
    initialDraft ? hydrateProposal(initialDraft) : { epicTitle: "", epicSummary: "", tickets: [] }
  );
  const [busy, setBusy] = useState<"propose" | "publish">();
  const [error, setError] = useState("");
  const hasMessages = useFlowStore(s => sessionId && (s.messagesBySession[sessionId]?.length ||
    s.snapshot.agentSessions.find(a => a.id === sessionId)?.lastMessage));
  const [provider, setProvider] = useState(() => providerId && agents.some(a => a.providerId === providerId && a.installed)
    ? providerId : desk().createDraft(flow().snapshot).providerId);
  const started = useRef(Boolean(initialDraft));
  const tickets = draft.tickets.map(item => ({
    ...item, agentSpec: agentForProject(snap, projectId, item.agentSpec),
  }));
  const close = () => { if (busy !== "publish") show(null); };
  const run = async (action: "propose" | "publish") => {
    if (busy) return;
    started.current = true;
    setBusy(action);
    setError("");
    try {
      if (action === "propose") {
        if (!targetWt) throw new Error("找不到目标项目的工作区，请先打开该项目的工作区");
        const { proposal } = await flow().dispatchCommand({
          type: "ticket.split.propose", projectId, worktreeId: targetWt.id, sessionId, prompt,
          providerId: provider, model: provider === providerId ? model : undefined,
        });
        setDraft(hydrateProposal(proposal));
      } else {
        const missing = tickets.find(t => !t.assignee?.trim());
        if (flow().snapshot.teamHub.paired && missing) throw new Error(`请为 ${missing.tempKey} 指定负责人`);
        const result = await flow().dispatchCommand({
          type: "ticket.split.publish",
          projectId,
          sourceSessionId: sessionId,
          epicTitle: draft.epicTitle,
          epicSummary: draft.epicSummary,
          tickets: tickets.map(t => ({
            ...t,
            kind: resolveTicketKind(t.kind),
            reporter: t.reporter?.trim() || selfName || undefined,
            reviewer: t.reviewer?.trim() || t.reporter?.trim() || selfName || undefined,
            acceptance: t.acceptance.map(line => line.trim()).filter(Boolean),
            verifyCommand: t.verifyCommand?.trim() || defaultVerifyCommand,
          })),
        });
        show(null);
        flow().setActiveNav("teamwork");
        notice(`${result.epic.id} 已入池 · ${result.tickets.length} 张子单`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      flow().clearError();
    } finally { setBusy(undefined); }
  };
  useEffect(() => {
    if (hasMessages && !started.current && !initialDraft) void run("propose");
  }, [hasMessages]);
  const add = () => {
    const number = Math.max(0, ...tickets.map(t => Number(t.tempKey.slice(1)))) + 1;
    setDraft({ ...draft, tickets: [...tickets, {
      tempKey: "T" + number,
      kind: DEFAULT_FORMAL_TICKET_KIND,
      priority: "P1",
      title: "",
      useCase: "",
      ...(selfName ? { reporter: selfName, reviewer: selfName } : {}),
      dependsOn: [],
      acceptance: [],
    }] });
  };
  return <Modal title="AI 拆单" width={700} close={close}>
    <form className="form-body ticket-split" onSubmit={e => { e.preventDefault(); void run("publish"); }}>
      {!sessionId && (scope === "all" || projects.length > 1) && (
        <label>所属项目
          <select aria-label="所属项目" disabled={!!busy} value={projectId} onChange={e => {
            const next = e.target.value;
            setProjectId(next);
            setError("");
            setDraft({ ...draft, tickets: tickets.map(item => ({
              ...item, agentSpec: agentForProject(snap, next, item.agentSpec),
            })) });
          }}>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
      )}
      <div className="ticket-row">
        <textarea data-autofocus aria-label="需求说明" rows={2} value={prompt} disabled={!!busy}
          placeholder={hasMessages ? "补充需求（可选）" : "简述需求，按功能用例拆单"}
          onChange={e => setPrompt(e.target.value)}/>
        <select aria-label="拆单智能体" disabled={!!busy} value={provider}
          onChange={e => setProvider(e.target.value as AgentProviderId)}>
          {agents.filter(a => a.installed && a.supportsStructuredChat).map(a =>
            <option key={a.providerId} value={a.providerId}>{providerNames[a.providerId]}</option>)}
        </select>
        <button className="secondary" type="button" disabled={!!busy || (!hasMessages && !prompt.trim())}
          onClick={() => void run("propose")}>
          {busy === "propose" ? <><LoaderCircle size={14} className="animate-spin"/>拆单中</> : tickets.length ? "重新拆单" : "生成草稿"}
        </button>
      </div>
      {(!!tickets.length || !!draft.epicTitle) && <fieldset disabled={!!busy} className="ticket-stack">
        <div className="form-pair">
          <label>母单标题<input required placeholder="简短标题" value={draft.epicTitle}
            onChange={e => setDraft({ ...draft, epicTitle: e.target.value })}/></label>
          <label>一句话总目标<input required placeholder="期望达成什么结果" value={draft.epicSummary}
            onChange={e => setDraft({ ...draft, epicSummary: e.target.value })}/></label>
        </div>
        {tickets.map(item => <DraftCard key={item.tempKey} projectId={projectId} defaultVerifyCommand={defaultVerifyCommand}
          item={item} siblings={tickets}
          update={patch => setDraft({ ...draft, tickets: tickets.map(t => t === item ? { ...t, ...patch } : t) })}
          remove={() => setDraft({ ...draft, tickets: tickets.filter(t => t !== item).map(t =>
            ({ ...t, dependsOn: t.dependsOn.filter(id => id !== item.tempKey) })) })}/>)}
      </fieldset>}
      <footer>
        <button className="secondary" type="button" disabled={!!busy} onClick={add}><Plus size={14}/>添加子单</button>
        {!!tickets.length && <button type="button" className="secondary" disabled={!!busy}
          title="复制任务和依赖到分派草稿，不入池、不自动开工" onClick={() => {
            try {
              const dispatchWt = targetWt ?? wt;
              const next = splitDispatch(dispatchWt, { ...draft, tickets }, flow().snapshot);
              next.splitSource = { type: "ticketSplit", wt: dispatchWt, sessionId, initialPrompt: prompt, initialDraft: { ...draft, tickets },
                providerId: provider, model: provider === providerId ? model : undefined };
              openDispatchDraft(dispatchWt, next);
            } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
          }}>转为分派草稿</button>}
        <span className="spacer"/>
        {error && <span className="error-text" role="alert">{error}</span>}
        <button className="primary" type="submit" disabled={!!busy || !tickets.length}>
          {busy === "publish" ? "发布中…" : "确认入池"}
        </button>
      </footer>
    </form>
  </Modal>;
}
