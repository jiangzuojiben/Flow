import { useEffect, useMemo, useRef, useState } from "react";
import { LoaderCircle, Plus, Trash2 } from "lucide-react";
import {
  agentPermissions, BRANCH_SLUG_MAX_LENGTH, canLaunch, DEFAULT_FORMAL_TICKET_KIND, ticketSplitContext,
  validateBranchSlug,
} from "@flow/shared";
import type {
  AgentProviderId, TicketKind, TicketPriority, TicketSplitDraftItem, TicketSplitProposal, TicketSplitScope, TicketUiVerifyMode,
} from "@flow/shared";
import { useFlowStore, useTicketScope } from "../../store/useFlowStore";
import { desk, flow, notice, show, type Overlay } from "../../workbench/actions";
import { agentForProject, useBuffers } from "../../workbench/desk";
import { providerNames } from "../../workbench/tabs";
import { IconButton, Modal } from "../../workbench/ui";
import { AssigneeField } from "./TeamHubDialog";
import { openDispatchDraft } from "./dispatchDesk";
import { splitDispatch } from "./dispatchPlan";
import "./ticketSplit.css";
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
    <div className="ticket-row ticket-slug-row">
      <span className="ticket-agent-label">分支别名</span>
      <input
        className="ticket-slug-input"
        aria-label={`${tempKey} 分支别名`}
        placeholder="短英文小写连字符（可选，留空自动推断）"
        maxLength={BRANCH_SLUG_MAX_LENGTH}
        title="可选短英文小写连字符标识（如 login-auth，≤32 字符），留空由服务端自动推断"
        value={item.branchSlug ?? ""}
        onChange={e => update({ branchSlug: e.target.value || undefined })}
      />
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
  wt, sessionId, bufferId, initialScope, initialPrompt, providerId, model, initialDraft,
}: Extract<Overlay, { type: "ticketSplit" }>) {
  const snap = useFlowStore(s => s.snapshot);
  const { projects, installedAgents: agents } = snap;
  const connected = useFlowStore(s => s.connected);
  const session = sessionId ? snap.agentSessions.find(a => a.id === sessionId) : undefined;
  const messages = useFlowStore(s => sessionId ? s.messagesBySession[sessionId] : undefined);
  const [range, setRange] = useState<TicketSplitScope>(sessionId ? initialScope ?? "conversation" : "none");
  const preview = useMemo(() => ticketSplitContext(messages ?? [], range), [messages, range]);
  const missingHistory = !messages && !!session?.lastMessage && range !== "none";
  // The chat buffer is never the editable supplement. Reopening a proposal
  // (including from dispatch) always requires a fresh opt-in for this text.
  const [unsent] = useState(() => {
    const key = bufferId ?? sessionId;
    return key ? useBuffers.getState().prompts[key]?.text.trim().replace(/^\/split(?:\s+|$)/i, "") : "";
  });
  const [includeUnsent, setIncludeUnsent] = useState(false);
  const selfName = snap.teamHub.self?.name?.trim() ?? "";
  const scope = useTicketScope(s => s.scope);
  const [projectId, setProjectId] = useState(wt.projectId);
  const targetWt = worktreeForProject(projectId, wt);
  const defaultVerifyCommand = useProjectVerifyCommand(projectId);
  const [prompt, setPrompt] = useState(initialPrompt ?? "");
  const hydrateProposal = (proposal: TicketSplitProposal): TicketSplitProposal => {
    const cleanEpicSlug = proposal.branchSlug?.trim() || undefined;
    const { branchSlug: _rawEpicSlug, ...proposalRest } = proposal;
    return {
      ...proposalRest,
      ...(cleanEpicSlug ? { branchSlug: cleanEpicSlug } : {}),
      tickets: proposal.tickets.map(t => {
        const cleanTicketSlug = t.branchSlug?.trim() || undefined;
        const { branchSlug: _rawTicketSlug, ...ticketRest } = t;
        return {
          ...ticketRest,
          ...(cleanTicketSlug ? { branchSlug: cleanTicketSlug } : {}),
          kind: resolveTicketKind(t.kind),
          reporter: t.reporter?.trim() || selfName || undefined,
          reviewer: t.reviewer?.trim() || t.reporter?.trim() || selfName || undefined,
        };
      }),
    };
  };
  const [draft, setDraft] = useState<TicketSplitProposal>(() =>
    initialDraft ? hydrateProposal(initialDraft) : { epicTitle: "", epicSummary: "", tickets: [] }
  );
  const [busy, setBusy] = useState<"propose" | "publish">();
  const [error, setError] = useState("");
  const choices = agents.filter(a => canLaunch(a, "chat") && agentPermissions(a.providerId, "chat").includes("plan_readonly"));
  const [provider, setProvider] = useState(() => providerId ?? session?.providerId ?? desk().createDraft(snap).providerId);
  const recipient = choices.find(a => a.providerId === provider);
  const targetModel = (provider === providerId ? model : undefined) ?? (provider === session?.providerId ? session.model : undefined);
  const supplement = [prompt.trim(), includeUnsent && unsent].filter(Boolean).join("\n\n");
  const canGenerate = connected && !!recipient && !missingHistory && (!!preview.text || !!supplement);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const tickets = draft.tickets.map(item => ({
    ...item, agentSpec: agentForProject(snap, projectId, item.agentSpec),
  }));
  const close = () => { if (busy !== "publish") show(null); };
  const run = async (action: "propose" | "publish") => {
    if (pending.current || (action === "propose" && !canGenerate)) return;
    const request = pending.current = new AbortController();
    setBusy(action);
    setError("");
    try {
      if (action === "propose") {
        if (!targetWt) throw new Error("找不到目标项目的工作区，请先打开该项目的工作区");
        const { proposal } = await flow().dispatchCommand({
          type: "ticket.split.propose", projectId, worktreeId: targetWt.id, sessionId,
          context: { scope: range, text: preview.text }, prompt: supplement || undefined,
          providerId: provider, model: targetModel,
        }, request.signal);
        setDraft(hydrateProposal(proposal));
      } else {
        const missing = tickets.find(t => !t.assignee?.trim());
        if (flow().snapshot.teamHub.paired && missing) throw new Error(`请为 ${missing.tempKey} 指定负责人`);
        const epicBranchSlug = validateBranchSlug(draft.branchSlug, "母单分支别名");
        const { branchSlug: _rawEpicSlug, ...draftRest } = draft;
        const result = await flow().dispatchCommand({
          type: "ticket.split.publish",
          projectId,
          sourceSessionId: sessionId,
          epicTitle: draftRest.epicTitle,
          epicSummary: draftRest.epicSummary,
          ...(epicBranchSlug ? { branchSlug: epicBranchSlug } : {}),
          tickets: tickets.map(t => {
            const { branchSlug: rawTicketSlug, ...ticketRest } = t;
            const ticketBranchSlug = validateBranchSlug(rawTicketSlug, `${t.tempKey} 分支别名`);
            return {
              ...ticketRest,
              ...(ticketBranchSlug ? { branchSlug: ticketBranchSlug } : {}),
              kind: resolveTicketKind(t.kind),
              reporter: t.reporter?.trim() || selfName || undefined,
              reviewer: t.reviewer?.trim() || t.reporter?.trim() || selfName || undefined,
              acceptance: t.acceptance.map(line => line.trim()).filter(Boolean),
              verifyCommand: t.verifyCommand?.trim() || defaultVerifyCommand,
            };
          }),
        });
        show(null);
        flow().setActiveNav("teamwork");
        notice(`${result.epic.id} 已入池 · ${result.tickets.length} 张子单`);
      }
    } catch (err) {
      if (request.signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
      flow().clearError();
      if (sessionId && action === "propose") void flow().fetchSessionMessages(sessionId);
    } finally { pending.current = null; setBusy(undefined); }
  };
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
    <form className="form-body ticket-split" onSubmit={e => e.preventDefault()}>
      {!sessionId && (scope === "all" || projects.length > 1) && (
        <label>所属项目
          <select aria-label="所属项目" disabled={!!busy} value={projectId} onChange={e => {
            const next = e.target.value;
            setProjectId(next);
            setIncludeUnsent(false);
            setError("");
            setDraft({ ...draft, tickets: tickets.map(item => ({
              ...item, agentSpec: agentForProject(snap, next, item.agentSpec),
            })) });
          }}>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
      )}
      <section className="split-preview" aria-label="拆单发送预览">
        <div className="split-options">
          <label>接收方
            <select aria-label="拆单智能体" disabled={!!busy} value={provider}
              onChange={e => { setProvider(e.target.value as AgentProviderId); setIncludeUnsent(false); }}>
              {!recipient && <option value={provider} disabled>{providerNames[provider]} 不可用</option>}
              {choices.map(a => <option key={a.providerId} value={a.providerId}>{providerNames[a.providerId]}</option>)}
            </select>
          </label>
          <span>{recipient ? (targetModel || "默认模型") + " · 只读规划" : "请选择支持只读规划的智能体"}</span>
          {sessionId && <label>已发上下文
            <select disabled={!!busy} value={range} onChange={e => setRange(e.target.value as TicketSplitScope)}>
              <option value="conversation">已发需求和已完成回复</option>
              <option value="lastTurn">最近一轮</option>
              <option value="requests">仅已发需求</option>
              <option value="none">不带对话</option>
            </select>
          </label>}
        </div>
        {missingHistory ? <span>对话未加载 <button type="button" className="underline" disabled={!connected}
          onClick={() => void flow().fetchSessionMessages(sessionId!)}>重新加载</button></span> :
          <span role="status">{range === "none" ? "不带对话" : preview.count
            ? "已发正文 " + preview.count + " / " + preview.total + " 条 · " + (preview.truncated ? "已截断，保留最近内容" : "未截断")
            : "此范围暂无已发正文"} · 附项目规则和可用智能体信息</span>}
        {preview.text && <pre tabIndex={0} aria-label="将发送的对话正文">{preview.text}</pre>}
        {unsent && <div className="split-options">
          <label><input type="checkbox" checked={includeUnsent} disabled={!!busy}
            onChange={e => setIncludeUnsent(e.target.checked)}/>带入未发送文字</label>
          <details><summary>查看聊天草稿（{includeUnsent ? "仅发送文字" : "不发送"}）</summary><pre tabIndex={0}>{unsent}</pre></details>
        </div>}
      </section>
      <div className="ticket-row">
        <textarea data-autofocus aria-label="需求说明" rows={2} value={prompt} disabled={!!busy}
          placeholder={preview.text || includeUnsent ? "补充需求（可选）" : "简述需求，按功能用例拆单"}
          onChange={e => setPrompt(e.target.value)}/>
        <button className="secondary" type="button" disabled={!!busy || !canGenerate}
          onClick={e => { if (e.detail <= 1) void run("propose"); }}>
          {busy === "propose" ? <><LoaderCircle size={14} className="animate-spin"/>拆单中</> : tickets.length ? "重新拆单" : "生成草稿"}
        </button>
      </div>
      <small className="modal-sub">{connected ? "点击生成才发送，确认入池后才创建单子。" : "已断开连接，暂时无法生成或入池。"}</small>
      {(!!tickets.length || !!draft.epicTitle) && <fieldset disabled={!!busy} className="ticket-stack">
        <div className="form-pair">
          <label>母单标题<input required placeholder="简短标题" value={draft.epicTitle}
            onChange={e => setDraft({ ...draft, epicTitle: e.target.value })}/></label>
          <label>一句话总目标<input required placeholder="期望达成什么结果" value={draft.epicSummary}
            onChange={e => setDraft({ ...draft, epicSummary: e.target.value })}/></label>
        </div>
        <label className="ticket-inline-person-label ticket-epic-slug-field">
          <span>分支别名</span>
          <input
            className="ticket-slug-input"
            aria-label="母单分支别名"
            placeholder="短英文小写连字符，如 semantic-naming（可选，留空由服务端自动推断）"
            maxLength={BRANCH_SLUG_MAX_LENGTH}
            title="可选短英文小写连字符标识（如 semantic-naming，≤32 字符），留空由服务端自动推断"
            value={draft.branchSlug ?? ""}
            onChange={e => setDraft({ ...draft, branchSlug: e.target.value || undefined })}
          />
        </label>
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
              next.splitSource = { type: "ticketSplit", wt: dispatchWt, sessionId, bufferId, initialScope: range,
                initialPrompt: prompt, initialDraft: { ...draft, tickets }, providerId: provider, model: targetModel };
              openDispatchDraft(dispatchWt, next);
            } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
          }}>转为分派草稿</button>}
        <span className="spacer"/>
        {error && <span className="error-text" role="alert">{error}</span>}
        <button className="primary" type="button" disabled={!!busy || !tickets.length || !connected}
          onClick={e => { if (e.detail <= 1 && e.currentTarget.form?.reportValidity()) void run("publish"); }}>
          {busy === "publish" ? "发布中…" : "确认入池"}
        </button>
      </footer>
    </form>
  </Modal>;
}
