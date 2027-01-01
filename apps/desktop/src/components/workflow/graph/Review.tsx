import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, BrainCircuit, ChevronRight, CircleAlert, ListFilter, LoaderCircle, Play, Plus, Search, Split, X } from "lucide-react";
import {
  AGENT_CATALOG, WORKFLOW_CATALOG, createReviewGraph, edgeFrom, edgeTo, nodeLabel, nodeSpec, workflowDefaults, workflowTypeKey, type GraphAccess,
  type WorkflowDefinitionRecord, type WorkflowGraph, type WorkflowNodeSpec, type WorkflowPatch, type WorkflowPlanRequest,
  type WorkflowProposal, type WorkflowRunPlan,
} from "@flow/shared";
import { useFlowStore } from "../../../store/useFlowStore";
import { effectLabel, nodeIcon, shortId, visualRule } from "./presentation";

export function Palette({ graph, close, select, add, readOnly }: {
  graph: WorkflowGraph; close: () => void; select: (id: string) => void;
  add: (spec: WorkflowNodeSpec) => void; readOnly: boolean;
}) {
  const [term, setTerm] = useState("");
  const match = (s: string) => s.toLowerCase().includes(term.toLowerCase().trim());
  const found = graph.nodes.filter(n => match(nodeLabel(graph, n) + n.id + n.type.id));
  const catalog = WORKFLOW_CATALOG.filter(s => match(s.title + s.purpose + s.category + s.type.id));
  return <div className="fg-shade" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
    <section role="dialog" className="fg-palette" aria-label="节点目录">
      <header className="fg-inline">
        <Search size={16}/><input autoFocus value={term} placeholder="搜索节点、能力或类型 ID" aria-label="查找节点"
          onChange={e => setTerm(e.target.value)} onKeyDown={e => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            if (!readOnly && catalog[0]) add(catalog[0]); else if (found[0]) select(found[0].id);
          }}/>
        <button title="关闭目录" onClick={close}><X/></button>
      </header>
      <div>
        {!readOnly && <><h5>添加到画布</h5>
          {catalog.map(spec => {
            const Icon = nodeIcon({ type: spec.type, id: "", params: {} });
            return <button key={workflowTypeKey(spec.type)} data-add-type={spec.type.id} onClick={() => add(spec)}>
              <Icon/><span><b>{spec.title}</b>　<small>{spec.type.id}</small><p>{spec.purpose}</p></span>
              <span className="fg-space"/><Plus/>
            </button>;
          })}
        </>}
        {found.length > 0 && <h5>定位已有节点</h5>}
        {found.map(n => <button key={n.id} onClick={() => select(n.id)}>{nodeLabel(graph, n)}<small>{n.id}</small>
          <span className="fg-space"/><ChevronRight/></button>)}
        {!found.length && (!catalog.length || readOnly) && <p>没有匹配项</p>}
      </div>
    </section>
  </div>;
}

function Panel({ title, close, children, footer }: {
  title: string; close: () => void; children: ReactNode; footer?: ReactNode;
}) {
  return <aside className="fg-inspector fg-review-panel">
    <header className="fg-tools"><ListFilter/>{title}<span className="fg-space"/><button title="关闭审阅" onClick={close}><X/></button></header>
    <div className="fg-inspector-scroll">{children}</div>
    {footer && <footer className="fg-inline">{footer}</footer>}
  </aside>;
}

export interface Preview { plan: WorkflowRunPlan; request: WorkflowPlanRequest }
const scopeName = { all: "运行整图", only: "仅此节点", through: "运行到这里", downstream: "更新下游" };
export function RunReview({ graph, preview: { plan, request }, close, confirm, busy, stale, replan, planning }: {
  graph: WorkflowGraph; preview: Preview; close: () => void; confirm: () => void; busy: boolean;
  replan: (request: WorkflowPlanRequest) => void;
  planning?: WorkflowPlanRequest;
  stale: boolean;
}) {
  if (stale) return <Panel title="预演已过期" close={close}><p>图已更新，请关闭后重新预演。</p></Panel>;
  const fork = request.fork;
  const snapshots = graph.nodes.filter(node => nodeSpec(node.type)?.reuse === "snapshot");
  const title = fork ? (fork.mode === "after" ? "从此结果继续" : "回到执行前") : scopeName[request.range.scope];
  const sections: [string, string[]][] = [[fork ? "待更新" : "将执行", plan.execute], ["沿用结果", Object.keys(plan.reuse)], ["范围外", plan.excluded]];
  return <Panel title={fork ? "分支预演" : "运行预演"} close={close} footer={<>
    <button disabled={busy} onClick={close}>取消</button>
    <button className="fg-primary" disabled={busy || !!plan.blocked.length || (!fork && !plan.execute.length)} onClick={confirm}>
      {fork ? <Split/> : <Play/>}{fork ? "创建分支" : "确认运行"}
    </button>
  </>}>
    <h3>{title}</h3>
    <p>图 v{plan.workflowVersion} · {fork ? "起点 " + shortId(fork.attemptId) : plan.sourceRunId ? "基于运行 " + shortId(plan.sourceRunId) : "全新运行"}</p>
    {fork && <div className="fg-note">仅记录图与结果的分支。原记录保留，工作区文件不变，不会自动执行。</div>}
    {request.sourceRunId && snapshots.length > 0 && <div>
      <label className="fg-checkbox"><input type="checkbox" checked={!!(planning ?? request).useArchivedInputs} disabled={busy}
        onChange={e => replan({ ...request, useArchivedInputs: e.target.checked })}/>复用归档截图</label>
      <small>{planning ? "正在重新预演，请稍候…" :
        request.useArchivedInputs ? "沿用所选运行的归档截图，不读取当前文件。" : "默认按当前工作区文件重新测量。切换后将重新预演。"}</small>
    </div>}
    {!request.sourceRunId && snapshots.some(n => plan.reuse[n.id]) && <p className="warn">分支沿用已归档的上游截图。需要读取最新文件时，请使用全新运行。</p>}
    {Array.from(new Set(Object.values(plan.environments ?? {})), env => <p key={env} className="ok">环境就绪 · {env}</p>)}
    {plan.blocked.map(reason => <p key={reason} className="danger">{reason}</p>)}
    {!fork && !plan.execute.length && <p>已复用所有节点。可返回选择「全新运行」或指定重跑范围。</p>}
    {plan.effects.length > 0 && <div className="fg-note"><strong>{fork ? "后续运行可能涉及" : "本次权限"}</strong>
      <p>{plan.effects.map(e => effectLabel[e]).join(" · ")}</p>
      {plan.effects.includes("model") && <p>Agent 会收到连接的完整文本，按只读策略访问当前工作区。使用真实模型可能产生费用。</p>}
    </div>}
    {sections.map(([name, ids]) => ids.length > 0 && <div key={name}>
      <h5>{name} · {ids.length}</h5>
      {ids.map(id => {
        const node = graph.nodes.find(n => n.id === id)!;
        const spec = nodeSpec(node.type);
        const rule = visualRule(node, spec);
        return <div className="fg-action" key={id}><b>{nodeLabel(graph, node)}</b>
          <small>{plan.reuse[id] ? shortId(plan.reuse[id]) : spec?.title}</small>
          {spec?.effects.includes("model") && !plan.reuse[id] && <pre>{String(node.params.provider ?? "mock")} · {String(node.params.prompt ?? workflowDefaults(spec).prompt)}</pre>}
          {typeof node.params.path === "string" && <pre>{node.params.path}</pre>}
          {rule && <pre>{rule}</pre>}
        </div>;
      })}
    </div>)}
  </Panel>;
}

function sample(graph: WorkflowGraph) {
  const visual = graph.nodes.find(n => n.type.id === "flow.visual-check");
  if (visual && visual.params.maxChangedPercent !== 0) return {
    summary: "将变化占比上限收紧为 0%，沿用通道容差和忽略区域",
    patches: [{ op: "set", nodeId: visual.id, params: { maxChangedPercent: 0 } }] satisfies WorkflowPatch[],
  };
  const check = graph.nodes.find(n => n.type.id === "flow.check");
  if (check) {
    const ignoreCase = check.params.ignoreCase === false;
    return {
      summary: ignoreCase ? "检查时忽略大小写" : "收紧规则，检查时区分大小写",
      patches: [{ op: "set", nodeId: check.id, params: { ignoreCase } }] satisfies WorkflowPatch[],
    };
  }
  if (!graph.nodes.length) {
    const template = createReviewGraph();
    return { summary: "建立变更验收与字数统计流程", patches: [
      ...template.nodes.map(node => ({ op: "add" as const, node })),
      ...template.edges.map(edge => ({ op: "connect" as const, edge })),
    ] };
  }
}

interface AgentProps {
  workflow: WorkflowDefinitionRecord;
  worktreeId: string;
  selected?: string;
  pending: WorkflowProposal[];
  access: GraphAccess[];
  refresh: () => void;
  close: () => void;
  review: (p: WorkflowProposal) => void;
}
export function AgentPanel({ workflow, worktreeId, selected, pending, close, review, access, refresh }: AgentProps) {
  const dispatch = useFlowStore(s => s.dispatchCommand);
  const sessions = useFlowStore(s => s.snapshot.agentSessions).filter(s => s.worktreeId === worktreeId &&
    s.surface === "chat" && !s.botId && (s.providerId === "codex" || s.providerId === "claude" || AGENT_CATALOG[s.providerId]?.acp));
  const [sessionId, setSessionId] = useState("");
  const session = sessions.find(s => s.id === sessionId);
  const grant = access.find(g => g.sessionId === sessionId && Date.parse(g.expiresAt) > Date.now());
  const [instruction, setInstruction] = useState("");
  const [provider, setProvider] = useState<"codex" | "claude">("codex");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const example = sample(workflow.graph!);
  const configure = async () => {
    setBusy(true);
    setError("");
    try {
      await dispatch({ type: "workflow.graph.access", workflowId: workflow.id, expectedVersion: workflow.version,
        sessionId, worktreeId, enabled: !grant });
      refresh();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const suggest = async (offline: boolean) => {
    const controller = new AbortController();
    active.current = controller;
    setError("");
    setBusy(true);
    const base = { workflowId: workflow.id, expectedVersion: workflow.version };
    try {
      const { proposal } = offline && example
        ? await dispatch({ ...base, type: "workflow.graph.propose", ...example })
        : await dispatch({ ...base, type: "workflow.graph.assist", worktreeId, nodeId: selected, provider, instruction }, controller.signal);
      if (!controller.signal.aborted) review(proposal);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  };
  return <Panel title="Agent 共创" close={close}>
    {pending.length > 0 && <>
      <h5>待审阅 · {pending.length}</h5>
      {pending.map(p => <button key={p.id} className="fg-suggestion" onClick={() => review(p)} disabled={busy}>
        {p.summary}<ChevronRight/></button>)}
    </>}
    <h3>提出修改</h3>
    <div className="fg-form">
      <label>Agent<select value={provider} onChange={e => setProvider(e.target.value as typeof provider)} disabled={busy}>
        <option value="codex">Codex</option><option value="claude">Claude</option></select></label>
      <label>{selected ? "选中节点 · " + selected : "当前节点图"}
        <textarea value={instruction} onChange={e => setInstruction(e.target.value)} rows={5} maxLength={4000}
          disabled={busy} placeholder="例如，增加一条字数统计支线，保留原有检查和人工复核。"/></label>
      <small>发送图、节点参数和要求给所选 Agent，可能产生费用。按只读策略调用，只提交待审阅的修改。</small>
      {busy ? <button onClick={() => active.current?.abort()}><LoaderCircle className="animate-spin"/>取消生成</button>
        : <button className="fg-primary" disabled={!instruction.trim()} onClick={() => void suggest(false)}>
          <BrainCircuit/>请求提案</button>}
    </div>
    {error && <p className="danger">{error}</p>}
    {example && <>
      <h5>离线示例 · 不调用模型</h5>
      <button className="fg-suggestion" disabled={busy} onClick={() => void suggest(true)}>{example.summary}<ArrowRight/></button>
    </>}
    <h5>授权给聊天会话 · MCP</h5>
    <div className="fg-form">
      <select aria-label="工作流授权会话" value={sessionId} onChange={e => setSessionId(e.target.value)} disabled={busy}>
        <option value="">请选择当前工作区的会话…</option>
        {sessions.map(s => <option key={s.id} value={s.id}>
          {access.some(g => g.sessionId === s.id) ? "已授权 · " : ""}{s.title} · {s.providerId}</option>)}
      </select>
      {!sessions.length && <small>请先在本工作区创建支持 MCP 的普通聊天会话。</small>}
      {session && <>
        <small>下一轮起可读取本版图的参数、执行摘要并试算修改。{session.policy === "plan_readonly" ?
          "只读会话不能提交提案。" : "可提交提案，由你审阅。"}授权替换该会话已有的图授权，30 分钟或图更新后失效。</small>
        {grant && <p>已授权至 {new Date(grant.expiresAt).toLocaleTimeString()}</p>}
        <button disabled={busy} className="fg-suggestion" onClick={() => void configure()}>
          {grant ? "撤销此会话授权" : "授权当前图给此会话"}</button>
      </>}
    </div>
  </Panel>;
}

function PatchDetail({ patch, graph }: { patch: WorkflowPatch; graph: WorkflowGraph }) {
  if (patch.op === "connect" || patch.op === "disconnect") {
    const e = patch.edge;
    return <div className="fg-patch"><b>{patch.op === "connect" ? "新增连线" : "断开连线"}</b>
      <pre>{edgeFrom(e)}{e.kind === "data" && "." + e.from.port} → {edgeTo(e)}{e.kind === "data" ? "." + e.to.port : " · " + e.when}</pre></div>;
  }
  if (patch.op === "add") return <div className="fg-patch"><b>新增 {patch.node.id} · {workflowTypeKey(patch.node.type)}</b>
    <pre>{JSON.stringify(patch.node.params, null, 2)}</pre></div>;
  if (patch.op === "remove") return <div className="fg-patch danger"><b>删除 {patch.nodeId} 及相关连线</b></div>;
  if (patch.op !== "set") return null;
  const node = graph.nodes.find(n => n.id === patch.nodeId);
  const spec = node && nodeSpec(node.type);
  return <div className="fg-patch">
    <b>修改 {node ? nodeLabel(graph, node) : patch.nodeId}</b>
    {Object.entries(patch.params).map(([key, value]) => {
      const field = spec?.paramsSchema.properties[key];
      const previous = node?.params[key] ?? field?.default;
      return <div key={key}><small>{field?.title ?? key}</small>
        <pre className="danger">− {JSON.stringify(previous)}</pre><pre className="ok">+ {JSON.stringify(value)}</pre></div>;
    })}
  </div>;
}

export function ProposalReview({ workflow, proposal, close, decide, busy, invalid }: {
  invalid?: string;
  workflow: WorkflowDefinitionRecord; proposal: WorkflowProposal; close: () => void;
  decide: (decision: "apply" | "reject") => void; busy: boolean;
}) {
  const graph = workflow.graph!;
  const rule = proposal.affected.some(id => {
    const n = graph.nodes.find(node => node.id === id);
    return n && nodeSpec(n.type)?.produces;
  });
  const stale = proposal.expectedVersion !== workflow.version;
  return <Panel title="审阅提案" close={close} footer={<>
    <button disabled={busy || stale} onClick={() => decide("reject")}>拒绝</button>
    <button className="fg-primary" disabled={busy || stale || !!invalid} onClick={() => decide("apply")}>采用修改</button>
  </>}>
    <small>{proposal.source} · 基于 v{proposal.expectedVersion}</small>
    <h3>{proposal.summary}</h3>
    {stale && <p className="danger">原图已更新，请关闭提案后重新生成。</p>}
    {invalid && <p className="danger">无法预览此提案。{invalid}</p>}
    {rule && <div className="fg-note"><CircleAlert size={14}/> 影响检查或人工复核，请核对放行条件。</div>}
    {proposal.patches.map((patch, i) => <PatchDetail graph={graph} key={i} patch={patch}/>)}
    <h5>受影响节点 · {proposal.affected.length}</h5>
    <p>{proposal.affected.join(" · ")}</p>
    <p>运行权限 · {proposal.effects.map(e => effectLabel[e]).join("、") || "本地计算"}</p>
    <p>采用后保存为下一修订。双屏保留原有输出，执行需要另行确认。</p>
  </Panel>;
}
