import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Plus, Trash2 } from "lucide-react";
import type {
  AgentProviderId, TicketPriority, TicketSplitDraftItem, TicketSplitProposal, TicketUiVerifyMode,
} from "@flow/shared";
import { useFlowStore, useTicketScope } from "../../store/useFlowStore";
import { desk, flow, notice, show, type Overlay } from "../../workbench/actions";
import { providerNames } from "../../workbench/tabs";
import { IconButton, Modal } from "../../workbench/ui";
import { AssigneeField } from "./TeamHubDialog";
import { openDispatchDraft } from "./dispatchDesk";
import { splitDispatch } from "./dispatchPlan";
import { loadAutoStartMinePref, saveAutoStartMinePref, TicketAgentField, worktreeForProject } from "./ticketShared";

const modes = {
  none: "无需面板对比", split_preview: "分屏页面预览对比", diff_panel: "代码差异面板对比",
};

function DraftCard({ item, siblings, update, remove }: {
  item: TicketSplitDraftItem; siblings: TicketSplitDraftItem[];
  update: (patch: Partial<TicketSplitDraftItem>) => void; remove: () => void;
}) {
  const { tempKey, dependsOn } = item;
  const paired = useFlowStore(s => s.snapshot.teamHub.paired);
  return <section className="ticket-draft" aria-label={tempKey}>
    <div className="ticket-row">
      <strong>{tempKey}</strong>
      <select aria-label="优先级" className="ticket-priority" data-priority={item.priority} value={item.priority}
        onChange={e => update({ priority: e.target.value as TicketPriority })}>
        {["P0", "P1", "P2", "P3"].map(p => <option key={p}>{p}</option>)}
      </select>
      <input required aria-label="子单标题" placeholder="子单标题" value={item.title} onChange={e => update({ title: e.target.value })}/>
      <AssigneeField required={paired} value={item.assignee} onChange={assignee => update({ assignee })}/>
      <IconButton label={`删除 ${tempKey}`} onClick={remove}><Trash2/></IconButton>
    </div>
    <textarea required aria-label="用例" rows={1} placeholder="一句话描述触发条件与预期结果" value={item.useCase}
      onChange={e => update({ useCase: e.target.value })}/>
    <div className="ticket-row ticket-agent-row">
      <span className="ticket-agent-label">执行指派</span>
      <TicketAgentField compact value={item.agentSpec} onChange={agentSpec => update({ agentSpec })}/>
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
    <TicketCriteria item={item} update={update}/>
    {!!item.targetPaths?.length && <small className="modal-sub">{item.targetPaths.join(" · ")}</small>}
  </section>;
}

type Criteria = Pick<TicketSplitDraftItem, "acceptance" | "verifyCommand" | "uiVerify">;
export function TicketCriteria({ item, update }: { item: Criteria; update: (patch: Partial<Criteria>) => void }) {
  const { uiVerify } = item;
  const mode = uiVerify?.mode ?? "none";
  return <>
    <div className="form-pair">
      <textarea rows={3} required aria-label="验收项" value={item.acceptance.join("\n")} placeholder="验收项，每行一条"
        onChange={e => update({ acceptance: e.target.value.split("\n") })}/>
      <div className="ticket-stack">
        <input aria-label="验收命令" value={item.verifyCommand ?? ""} placeholder="验收命令（可选）"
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
  wt, sessionId, initialPrompt, providerId, model, initialDraft, initialAutoStartMine,
}: Extract<Overlay, { type: "ticketSplit" }>) {
  const projects = useFlowStore(s => s.snapshot.projects);
  const scope = useTicketScope(s => s.scope);
  const [projectId, setProjectId] = useState(wt.projectId);
  const targetWt = worktreeForProject(projectId, wt) ?? wt;
  const [prompt, setPrompt] = useState(initialPrompt ?? "");
  const [draft, setDraft] = useState<TicketSplitProposal>(() => initialDraft ?? { epicTitle: "", epicSummary: "", tickets: [] });
  const [autoStartMine, setAutoStartMine] = useState(() => initialAutoStartMine ?? loadAutoStartMinePref());
  const [busy, setBusy] = useState<"propose" | "publish">();
  const [error, setError] = useState("");
  const agents = useFlowStore(s => s.snapshot.installedAgents);
  const hasMessages = useFlowStore(s => sessionId && (s.messagesBySession[sessionId]?.length ||
    s.snapshot.agentSessions.find(a => a.id === sessionId)?.lastMessage));
  const [provider, setProvider] = useState(() => providerId && agents.some(a => a.providerId === providerId && a.installed)
    ? providerId : desk().createDraft(flow().snapshot).providerId);
  const started = useRef(Boolean(initialDraft));
  const { tickets } = draft;
  const close = () => { if (busy !== "publish") show(null); };
  const run = async (action: "propose" | "publish") => {
    if (busy) return;
    started.current = true;
    setBusy(action);
    setError("");
    try {
      if (action === "propose") {
        const { proposal } = await flow().dispatchCommand({
          type: "ticket.split.propose", projectId: targetWt.projectId, worktreeId: targetWt.id, sessionId, prompt,
          providerId: provider, model: provider === providerId ? model : undefined,
        });
        setDraft(proposal);
      } else {
        const missing = tickets.find(t => !t.assignee?.trim());
        if (flow().snapshot.teamHub.paired && missing) throw new Error(`请为 ${missing.tempKey} 指定负责人`);
        const result = await flow().dispatchCommand({
          type: "ticket.split.publish",
          projectId: targetWt.projectId,
          sourceSessionId: sessionId,
          ...draft,
          tickets: tickets.map(t => ({ ...t, acceptance: t.acceptance.map(line => line.trim()).filter(Boolean) })),
          autoStartMine,
          baseWorktreeId: targetWt.id,
        });
        show(null);
        flow().setActiveNav("teamwork");
        notice(
          result.autoRun
            ? `${result.epic.id} 已入池（${result.tickets.length} 张子单）· 正在后台自动连跑`
            : `${result.epic.id} 已入池 · ${result.tickets.length} 张子单`
        );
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
      tempKey: "T" + number, priority: "P1", title: "", useCase: "", dependsOn: [], acceptance: [],
    }] });
  };
  return <Modal title="AI 拆单" width={700} close={close}>
    <form className="form-body ticket-split" onSubmit={e => { e.preventDefault(); void run("publish"); }}>
      {!sessionId && (scope === "all" || projects.length > 1) && (
        <label>所属项目
          <select aria-label="所属项目" disabled={!!busy} value={projectId} onChange={e => setProjectId(e.target.value)}>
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
        {tickets.map(item => <DraftCard key={item.tempKey} item={item} siblings={tickets}
          update={patch => setDraft({ ...draft, tickets: tickets.map(t => t === item ? { ...t, ...patch } : t) })}
          remove={() => setDraft({ ...draft, tickets: tickets.filter(t => t !== item).map(t =>
            ({ ...t, dependsOn: t.dependsOn.filter(id => id !== item.tempKey) })) })}/>)}
      </fieldset>}
      <footer>
        <button className="secondary" type="button" disabled={!!busy} onClick={add}><Plus size={14}/>添加子单</button>
        {!!tickets.length && <button type="button" className="secondary" disabled={!!busy}
          title="复制任务和依赖到分派草稿，不入池、不自动开工" onClick={() => {
            try {
              const next = splitDispatch(targetWt, draft, flow().snapshot);
              next.splitSource = { type: "ticketSplit", wt: targetWt, sessionId, initialPrompt: prompt, initialDraft: draft,
                providerId: provider, model: provider === providerId ? model : undefined, initialAutoStartMine: autoStartMine };
              openDispatchDraft(targetWt, next);
            } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
          }}>转为分派草稿</button>}
        <label
          className="ticket-autostart-check"
          title="入池后在共享隔离分支按依赖顺序自动接力执行指派给我的子单"
        >
          <input
            type="checkbox"
            checked={autoStartMine}
            disabled={!!busy}
            onChange={e => {
              const next = e.target.checked;
              setAutoStartMine(next);
              saveAutoStartMinePref(next);
            }}
          />
          <span>自动开工我的单子</span>
        </label>
        <span className="spacer"/>
        {error && <span className="error-text" role="alert">{error}</span>}
        <button className="primary" type="submit" disabled={!!busy || !tickets.length}>
          {busy === "publish" ? "发布中…" : "确认入池"}
        </button>
      </footer>
    </form>
  </Modal>;
}
