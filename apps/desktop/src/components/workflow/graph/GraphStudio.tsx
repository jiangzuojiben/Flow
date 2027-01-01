import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ReactFlowProvider, useReactFlow } from "@xyflow/react";
import {
  AlertTriangle, Bot, GitBranch, PanelLeft, PanelRight, Play, RotateCcw, Save, Square, X,
} from "lucide-react";
import {
  applyWorkflowPatches, compileWorkflowGraph, graphImpact, inputEdges, layoutWorkflowGraph, nodeLabel, nodeSpec,
  workflowEdgeKey, workflowIssueText, type DecisionGateRecord, type WorkflowArtifactRef, type WorkflowAttempt,
  type WorkflowDefinitionRecord, type WorkflowExecutionRange, type WorkflowGraph, type WorkflowNodeSpec,
  type WorkflowPlanRequest, type WorkflowProposal, type WorkflowRunRecord, type WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../../../store/useFlowStore";
import { editWorkflow } from "../../../workbench/workflowDrafts";
import { notice, report, show } from "../../../workbench/actions";
import { shortcutBlocked } from "../../../workbench/shortcuts";
import { GraphCanvas } from "./GraphCanvas";
import { ArtifactSession } from "./ArtifactSession";
import { AttemptStrip, useAttempt, useNodeHistory } from "./History";
import { Inspector } from "./Inspector";
import { AgentPanel, Palette, ProposalReview, RunReview, type Preview } from "./Review";
import { ViewerDock } from "./Viewers";
import { sampleUrl } from "./OpenCvTemplate";
import { useGraphDraft, useGraphRecords } from "./useGraph";
import { attemptOf, resultLabel, resultTone, shortId, statusLabel, when, type InspectorTab, type Side, type ViewerBinding } from "./presentation";
import "./graph.css";

interface Props {
  workflow: WorkflowDefinitionRecord;
  worktree: WorktreeRecord;
  run: WorkflowRunRecord | null;
  runs: WorkflowRunRecord[];
  gates: DecisionGateRecord[];
  selectRun: (id: string | null) => void;
  openLibrary: () => void;
  save: () => Promise<void>;
  saving: boolean;
}

export function GraphStudio(props: Props) {
  return <ArtifactSession><ReactFlowProvider><Studio {...props}/></ReactFlowProvider></ArtifactSession>;
}

function reviewOverlay(graph: WorkflowGraph, proposal?: WorkflowProposal) {
  const marks = new Map<string, string>();
  const wires = new Map<string, "add" | "remove">();
  if (!proposal) return { graph, marks, wires };
  let after: WorkflowGraph;
  try {
    after = applyWorkflowPatches(graph, proposal.patches);
  } catch (e) {
    // The old proposal can outlive a node implementation or a client update.
    return { graph, marks, wires, error: String(e) };
  }
  const beforeKeys = new Set(graph.edges.map(workflowEdgeKey));
  const afterKeys = new Set(after.edges.map(workflowEdgeKey));
  const removedEdges = graph.edges.filter(e => !afterKeys.has(workflowEdgeKey(e)));
  for (const e of removedEdges) wires.set(workflowEdgeKey(e), "remove");
  for (const key of afterKeys) if (!beforeKeys.has(key)) wires.set(key, "add");
  const removed = graph.nodes.filter(n => !after.nodes.some(a => a.id === n.id));
  const added = after.nodes.filter(n => !graph.nodes.some(a => a.id === n.id));
  for (const id of proposal.affected) marks.set(id, "受影响");
  for (const patch of proposal.patches) if (patch.op === "set") marks.set(patch.nodeId, "修改参数");
  for (const n of added) marks.set(n.id, "新增节点");
  for (const n of removed) marks.set(n.id, "将删除");
  return { marks, wires, graph: {
    ...after, nodes: [...after.nodes, ...removed], edges: [...after.edges, ...removedEdges],
    presentation: { ...graph.presentation, ...after.presentation },
  } };
}

function Studio({ workflow, worktree, runs, run, selectRun, gates, openLibrary, save, saving }: Props) {
  const dispatch = useFlowStore(s => s.dispatchCommand);
  const editor = useGraphDraft(workflow);
  const [branchId, setBranchId] = useState<string>();
  const [branchSourceId, setBranchSourceId] = useState<string>();
  const recent = branchId ? runs.find(r => r.id === branchSourceId) : run ?? runs[0];
  const sourceRunId = branchId ? branchSourceId : recent?.id;
  const meta = useGraphRecords(workflow, sourceRunId);
  const source = recent ?? meta.run;
  const archived = !!run && (run.workflowVersion !== workflow.version || run.worktreeId !== worktree.id);
  const graph = archived ? meta.frozen ?? workflow.graph! : editor.current;
  const dirty = !!editor.draft && !archived;
  const [selected, setSelected] = useState(() => graph.nodes.find(n => nodeSpec(n.type)?.previewPort)?.id ?? "check");
  const [tab, setTab] = useState<InspectorTab>("output");
  const [selectedPort, setSelectedPort] = useState<string>();
  const [inspectedId, setInspectedId] = useState<string>();
  const [fixed, setFixed] = useState<(ViewerBinding | undefined)[]>([undefined, undefined]);
  const [palette, setPalette] = useState(false);
  const [assistant, setAssistant] = useState(false);
  const [proposal, setProposal] = useState<WorkflowProposal>();
  const [preview, setPreview] = useState<Preview>();
  const [planning, setPlanning] = useState<WorkflowPlanRequest>();
  const previewTask = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => previewTask.current?.abort(), []);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [fitTick, setFitTick] = useState(0);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [compare, setCompare] = useState<boolean | WorkflowArtifactRef[]>(false);
  const [manualSplit, setSplit] = useState<number>();
  const split = manualSplit ?? (compare ? 64 : 42);
  const stage = useRef<HTMLDivElement>(null);
  const { screenToFlowPosition, setCenter, getZoom } = useReactFlow();
  const workflowId = workflow.id;
  const base = { workflowId, worktreeId: worktree.id, expectedVersion: workflow.version };
  const branch = meta.branches.find(b => b.id === branchId && b.worktreeId === worktree.id);
  const readOnly = archived || !!proposal || !!preview || assistant || !!editor.stale || working;
  const compiling = useMemo(() => compileWorkflowGraph(graph), [graph]);
  const problems = new Map(compiling.issues.map(i => [i.nodeId ?? "", i.message]));
  const issue = compiling.issues[0];
  const loadingSource = (!!sourceRunId && !meta.frozen) || (!!branchId && !branch);
  const blocked = !!issue || dirty || saving || readOnly || loadingSource;
  const node = graph.nodes.find(n => n.id === selected) ?? graph.nodes[0];
  const label = node ? nodeLabel(graph, node) : "未选择节点";
  const impacted = useMemo(() => !archived && meta.frozen ? new Set(graphImpact(meta.frozen, graph)) : new Set<string>(),
    [archived, meta.frozen, graph]);
  const states = (loadingSource ? [] : source?.nodes ?? []).filter(s => !impacted.has(s.nodeId) &&
    (!branch || (branch.reuse[s.nodeId] && branch.reuse[s.nodeId] === attemptOf(s))));
  const state = states.find(n => n.nodeId === node?.id);
  const currentId = attemptOf(state);
  const attempts = useNodeHistory(workflowId, node?.id, (currentId ?? "") + state?.status + source?.id);
  const focusId = inspectedId ?? currentId;
  const details = useAttempt(workflowId, focusId, state?.status);
  const snapshot = details?.data?.node.id === node?.id ? details?.data : undefined;
  const inspected = snapshot?.attempt ?? attempts.entries.find(a => a.id === focusId);
  const historical = !!inspectedId && inspectedId !== currentId;
  const artifacts = inspected?.outputs ?? (historical ? undefined : state?.artifacts);
  const preferred = selectedPort ?? (node && nodeSpec(node.type)?.previewPort);
  const output = artifacts?.find(a => a.port === preferred) ?? artifacts?.[0];
  const verdicts = states.filter(n => n.verdict);
  const snapshots = states.filter(n => n.sourceAttemptId && graph.nodes.some(item =>
    item.id === n.nodeId && nodeSpec(item.type)?.reuse === "snapshot"));
  const awaiting = source?.nodes.find(s => s.status === "waiting_gate");
  const gate = gates.find(g => g.status === "needs_you" && g.id === state?.gateId);
  const pending = source && ["running", "waiting_gate", "paused"].includes(source.status);
  const overlay = useMemo(() => reviewOverlay(graph, workflow.version === proposal?.expectedVersion ? proposal : undefined),
    [graph, workflow.version, proposal]);
  const marks = new Map(overlay.marks);
  if (!proposal && !preview) for (const id of impacted) marks.set(id, "待更新");
  if (preview) {
    for (const id of preview.plan.execute) marks.set(id, preview.request.fork ? "待更新" : "将执行");
    for (const id of Object.keys(preview.plan.reuse)) marks.set(id, "复用 " + shortId(preview.plan.reuse[id]));
    for (const id of preview.plan.excluded) marks.set(id, "范围外");
  }

  const automatic = (id?: string, pinnedRef?: WorkflowArtifactRef): ViewerBinding | undefined => {
    if (!id) return;
    const n = graph.nodes.find(item => item.id === id);
    const origin = historical && id === node?.id ? undefined : states.find(s => s.nodeId === id);
    const spec = n && nodeSpec(n.type);
    const ref = pinnedRef ?? (id === node?.id ? output :
      origin?.artifacts?.find(a => a.port === spec?.previewPort) ?? origin?.artifacts?.[0]);
    const port = spec && spec.outputs.length > 1 && spec.outputs.find(p => p.key === ref?.port);
    const title = n ? nodeLabel(graph, n) : id;
    return { nodeId: id, label: port ? title + " · " + port.label : title, ref, hint: origin?.error || origin?.outputPreview ||
      (n?.type.id === "flow.workspace-image" && n.params.path ? "运行时读取 " + n.params.path :
        n ? "运行后查看「" + title + "」的输出" : "该节点已从当前图移除"),
      sample: !ref && n?.type.id === "flow.text" ? String(n.params.text ?? "") : undefined,
      sampleImage: !ref && n?.type.id === "flow.sample-image" ? sampleUrl(n.params.frame) : undefined };
  };
  const firstInput = inspected && Object.values(inspected.inputs).flat()[0];
  const inputSource = (port: string) => {
    const edge = node && inputEdges(graph, node.id).find(e => e.kind === "data" && e.to.port === port);
    if (!edge || edge.kind !== "data") return;
    const source = states.find(s => s.nodeId === edge.from.node);
    const artifact = source?.artifacts?.find(ref => ref.port === edge.from.port);
    return automatic(edge.from.node, artifact);
  };
  const firstWire = node && inputEdges(graph, node.id).find(e => e.kind === "data");
  const sourceId = firstInput?.nodeId ?? (historical ? undefined : firstWire?.from.node ?? graph.nodes.find(n => n.type.id === "flow.text")?.id);
  const upstream = firstInput ?? states.find(s => s.nodeId === sourceId)?.artifacts?.find(a => a.port === firstWire?.from.port);
  // Before the first check, show the two real root parameters without
  // predicting the output or issuing an implicit run.
  const sample = !source && !output && node?.type.id === "flow.check"
    ? inputEdges(graph, node.id).filter(e => e.kind === "data").map(e => {
        const input = inputEdges(graph, e.from.node).find(x => x.kind === "data");
        return graph.nodes.find(n => n.id === input?.from.node && n.type.id === "flow.text");
      }) : [];
  const pair = !output && !historical && node?.type.id === "flow.opencv-measure"
    ? inputEdges(graph, node.id).filter(e => e.kind === "data").map(e => e.from.node) : [];
  const viewers = Array.isArray(compare) ? compare.map(ref => automatic(ref.nodeId, ref)) : [
    fixed[0] ?? automatic(sample[0]?.id ?? sourceId, upstream),
    fixed[1] ?? automatic(pair[1] ?? sample[1]?.id ?? node?.id, output),
  ];

  function clearReview() {
    previewTask.current?.abort();
    setProposal(undefined);
    setPreview(undefined);
    setAssistant(false);
  }
  function choose(id: string, page: InspectorTab = "output") {
    if (Array.isArray(compare)) setCompare(false);
    setSelected(id);
    setSelectedPort(undefined);
    setInspectedId(undefined);
    setTab(page);
    setInspectorOpen(true);
  }
  function pin(id: string, side: Side) {
    const value = automatic(id);
    if (!value?.ref) { setError("这个节点还没有可固定的归档输出。"); return; }
    setFixed(prev => prev.map((old, i) => i === side ? value : old));
  }
  function inspect(entry?: WorkflowAttempt) {
    if (Array.isArray(compare)) setCompare(false);
    setInspectedId(entry?.id);
    setTab("output");
    setSelectedPort(undefined);
    setFixed(prev => [prev[0], undefined]);
  }
  function goInput(ref: WorkflowArtifactRef) {
    if (!graph.nodes.some(n => n.id === ref.nodeId)) {
      setFixed(prev => [prev[0], automatic(ref.nodeId, ref)]);
      setError("上游节点已从当前图移除。右屏已固定其历史输出。");
      return;
    }
    choose(ref.nodeId);
    setInspectedId(ref.attemptId);
    setSelectedPort(ref.port);
    setFixed(prev => [prev[0], automatic(ref.nodeId, ref)]);
  }
  function change(next: WorkflowGraph) {
    if (readOnly) return;
    try { compileWorkflowGraph(next); }
    catch (e) { setError(String(e)); return; }
    setError("");
    editor.change(next);
    if (!next.nodes.some(n => n.id === selected)) setSelected(next.nodes[0]?.id ?? "");
    setInspectedId(undefined);
  }
  function locate(id: string) {
    setPalette(false);
    choose(id);
    const pos = graph.presentation?.[id] ?? { x: Math.max(0, graph.nodes.findIndex(n => n.id === id)) * 225, y: 0 };
    void setCenter(pos.x + 86, pos.y + 55, { zoom: Math.max(0.83, getZoom()), duration: 180 });
  }
  function add(spec: WorkflowNodeSpec) {
    if (readOnly) return;
    if (graph.nodes.length >= 128) { setError("节点图已达到 128 个节点上限。"); setPalette(false); return; }
    const prefix = spec.type.id.split(".").at(-1)!;
    let i = 1;
    while (graph.nodes.some(n => n.id === prefix + i)) i++;
    const id = prefix + i;
    const box = stage.current!.querySelector(".fg-flow")!.getBoundingClientRect();
    const center = screenToFlowPosition({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
    const point = { x: Math.round(center.x - 86), y: Math.round(center.y - 55) };
    const p = node && graph.presentation?.[node.id];
    if (p) { point.x = p.x + 226; point.y = p.y; }
    while (Object.values(graph.presentation ?? {}).some(pos => Math.abs(pos.x - point.x) < 200 && Math.abs(pos.y - point.y) < 125))
      point.y += 150;
    change({ ...graph, nodes: [...graph.nodes, { id, type: spec.type, params: {} }],
      presentation: { ...graph.presentation, [id]: point } });
    setPalette(false);
    choose(id, "settings");
  }

  async function task(action: () => Promise<void>) {
    if (working) return;
    setError("");
    setWorking(true);
    try { await action(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setWorking(false); }
  }
  function preflight(request: WorkflowPlanRequest, refresh = false) {
    if (refresh ? !preview || working || dirty || saving || archived || editor.stale || issue || loadingSource : blocked) return;
    void task(async () => {
      const controller = new AbortController();
      previewTask.current = controller;
      setPlanning(request);
      try {
        const result = await dispatch({ type: "workflow.run.plan", ...base, plan: request }, controller.signal);
        if (controller.signal.aborted) return;
        setPreview({ plan: result.plan, request });
        setInspectorOpen(true);
      } catch (error) {
        if (controller.signal.aborted) return;
        setPreview(undefined);
        throw error;
      } finally {
        previewTask.current = undefined;
        setPlanning(undefined);
      }
    });
  }
  function plan(range: WorkflowExecutionRange, fresh = false) {
    const origin = fresh ? {} : branchId ? { branchId } : source ? { sourceRunId: source.id } : {};
    preflight({ ...origin, range });
  }
  function confirm() {
    if (!preview || editor.draft || workflow.version !== preview.plan.workflowVersion) {
      setError("节点图已更新，请关闭后重新预演。"); return;
    }
    const args = { ...base, plan: preview.request, digest: preview.plan.digest };
    void task(async () => {
      if (preview.request.fork) {
        const { branch } = await dispatch({ type: "workflow.branch.create", ...args });
        setBranchId(branch.id);
        setBranchSourceId(branch.sourceRunId);
        selectRun(null);
        meta.reload();
        notice("已新建结果分支。原运行保留，尚未开始执行。");
      } else {
        const { run: started } = await dispatch({ type: "workflow.run.start", ...args });
        selectRun(started.id);
        setBranchId(undefined);
      }
      setPreview(undefined);
      setCompare(false);
      setInspectedId(undefined);
      setSelectedPort(undefined);
    });
  }

  function decide(decision: "apply" | "reject") {
    if (!proposal) return;
    void task(async () => {
      await dispatch({ type: "workflow.graph.decide", workflowId, expectedVersion: proposal.expectedVersion,
        proposalId: proposal.id, decision });
      clearReview();
      selectRun(null);
      setInspectedId(undefined);
      meta.reload();
      notice(decision === "apply" ? "提案已保存，未启动运行" : "提案已拒绝");
    });
  }
  function restore(params: Record<string, unknown>) {
    if (blocked || !node || !inspected || inspected.nodeId !== node.id) return;
    void task(async () => {
      const { proposal } = await dispatch({ type: "workflow.graph.propose", workflowId, expectedVersion: workflow.version,
        summary: "恢复「" + label + "」的参数 · " + shortId(inspected.id) + " / v" + inspected.workflowVersion,
        patches: [{ op: "set", nodeId: node.id, params }] });
      setProposal(proposal);
    });
  }
  function resolve(g: DecisionGateRecord, optionId: string) {
    void task(async () => {
      await dispatch({ type: "gate.resolve", gateId: g.id, optionId });
    });
  }
  function pickSource(value: string) {
    setCompare(false);
    clearReview();
    setInspectedId(undefined);
    setSelectedPort(undefined);
    if (value.startsWith("branch:")) {
      setBranchId(value.slice(7));
      setBranchSourceId(meta.branches.find(b => b.id === value.slice(7))?.sourceRunId);
      selectRun(null);
    } else {
      setBranchId(undefined);
      selectRun(value || null);
    }
  }
  const swap = () => setFixed([viewers[1], viewers[0]]);
  const openPalette = () => setPalette(true);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (shortcutBlocked(e) || e.defaultPrevented || e.repeat || e.isComposing) return;
      if (stage.current?.querySelector(".fg-compare") &&
          (e.target === document.body || (e.target instanceof Element && e.target.closest(".fg-compare")))) return;
      if (e.key === "Escape") {
        if (palette) setPalette(false);
        else if (preview || proposal || assistant) clearReview();
        else setError("");
        return;
      }
      if (palette || (e.target as HTMLElement)?.closest("input,textarea,select,[contenteditable=true]")) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !readOnly) {
        e.preventDefault();
        if (e.shiftKey) editor.redo?.(); else editor.undo?.();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.shiftKey && e.code === "Space") openPalette();
      else if (e.key.toLowerCase() === "f") setFitTick(t => t + 1);
      else if (e.key.toLowerCase() === "x") swap();
      else if (node && (e.key === "1" || e.key === "2")) pin(node.id, e.key === "1" ? 0 : 1);
      else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const reviewOpen = !!(proposal || preview || assistant);
  const history = { entries: attempts.entries, currentId, inspected, inspect, more: attempts.more ? () => report(attempts.more!()) : undefined };
  const autoFresh = !branchId && (!source || (source.status === "completed" && !impacted.size &&
    !source.nodes.some(n => n.excluded)));
  const canEdit = !archived && !editor.stale && !reviewOpen && !working;
  const info = error || meta.error || details?.error || (editor.stale ? "其他窗口已更新节点图。草稿已保留，请核对最新版本。" :
    archived ? "正在查看历史运行的冻结图。切回当前图后可以创建分支。" :
    issue ? workflowIssueText(issue) : source?.status === "paused" && source.error || "");
  const wfName = archived ? run.workflowName : editor.draft?.name ?? workflow.name;
  const title = branchId ? "运行分支" : autoFresh ? (source ? "重新运行" : "运行整图") : "运行更新";

  return <div className="fg-studio" data-studio={workflowId}>
    <header className="fg-header fg-tools">
      <button title="工作流列表" aria-label="工作流列表" onClick={openLibrary}><PanelLeft/></button>
      <input className="fg-name" aria-label="工作流名称" value={wfName} maxLength={120} disabled={!canEdit}
        onChange={e => editWorkflow(workflow, { name: e.target.value })}/>
      <small className="fg-revision" title={workflow.filePath || "仅保存在本机 Flow 数据库"}>
        v{archived ? run?.workflowVersion : workflow.version}{dirty ? " · 未保存" : ""}
      </small>
      {dirty && <><button title="放弃草稿" onClick={() => show({ type: "confirm", title: "放弃节点图草稿？", message: wfName,
        accept: "放弃草稿", run: async () => editor.discard() })}><RotateCcw/></button>
        <button className="fg-save" disabled={saving || readOnly || !wfName.trim()} onClick={() => report(save())}><Save/>保存</button></>}
      <span className="fg-space"/>
      <label className="fg-run-choice">
        <GitBranch size={14}/>
        <select aria-label="选择运行或分支" disabled={working || reviewOpen} value={branchId ? "branch:" + branchId : run?.id ?? ""}
          onChange={e => pickSource(e.target.value)}>
          <option value="">当前图{!run && !branchId && source ? " · " + statusLabel[source.status] : ""}</option>
          {meta.branches.filter(b => b.worktreeId === worktree.id).map(b =>
            <option key={b.id} value={"branch:" + b.id}>分支 {shortId(b.id)} · {shortId(b.fork.attemptId)} {b.fork.mode === "after" ? "之后" : "之前"}</option>)}
          {runs.map(r => <option key={r.id} value={r.id}>v{r.workflowVersion} · {statusLabel[r.status]} · {shortId(r.id)} · {when(r.createdAt)}</option>)}
          {run && !runs.some(r => r.id === run.id) && <option value={run.id}>其他工作区 · {shortId(run.id)}</option>}
        </select>
      </label>
      {archived ? <button onClick={() => pickSource("")}>回到当前图</button> :
        <button className="fg-agent" title="Agent 共创与提案审阅" disabled={dirty || readOnly || saving}
          onClick={() => { setAssistant(true); setInspectorOpen(true); }}><Bot/>Agent 提案{meta.proposals.length > 0 && " · " + meta.proposals.length}</button>}
      {pending && !branchId && source && <>
        {source.status === "paused" && <button onClick={() => void task(async () => {
          await dispatch({ type: "workflow.run.resume", runId: source.id });
        })} disabled={working} title="按原始版本重试失败节点"><RotateCcw/>继续</button>}
        <button title="取消这次运行" disabled={working} onClick={() => show({ type: "confirm",
          title: "取消这次运行？", message: source.title, accept: "取消运行",
          run: async () => { await dispatch({ type: "workflow.run.cancel", runId: source.id }); },
        })}><Square/>取消</button>
      </>}
      <button className="fg-primary" disabled={blocked || (!branchId && source?.status === "running")} title={dirty ? "请先保存草稿" : "预演执行范围和权限"}
        onClick={() => plan({ scope: "all" }, autoFresh)}><Play/>{planning ? "预演中…" : title}</button>
      <button title="切换检查器" disabled={reviewOpen} onClick={() => setInspectorOpen(v => !v)}><PanelRight/></button>
    </header>
    {info && <div className="fg-banner"><AlertTriangle size={14}/><span>{info}</span>
      {issue?.nodeId && !error && <button onClick={() => choose(issue.nodeId!, "settings")}>定位</button>}
      {error && <button title="关闭提示" onClick={() => setError("")}><X size={13}/></button>}</div>}
    {awaiting && source && !branchId && !dirty && !reviewOpen &&
      <div className="fg-banner fg-gate"><span>{source.workflowName} · {awaiting.title} 等待复核</span>
        <button onClick={() => {
          if (source.workflowVersion !== workflow.version) selectRun(source.id);
          choose(awaiting.nodeId);
        }}>查看证据与决定</button></div>}
    <div className="fg-content">
      <div className="fg-work">
        <div ref={stage} className="fg-stage" style={{ "--split": split + "%" } as CSSProperties}>
          <ViewerDock workflowId={workflowId} bindings={viewers} pinned={fixed.map(Boolean)}
            compare={!!compare} setCompare={setCompare}
            toggle={side => setFixed(prev => prev.map((v, i) => side === i ? v ? undefined : viewers[i] : v))}
            swap={swap} choose={id => graph.nodes.some(n => n.id === id) ? choose(id) : setError("此输出来自当前图已移除的节点。")}/>
          <div role="separator" aria-label="调整预览高度" className="fg-divider" tabIndex={0}
            aria-valuemin={16} aria-valuemax={70} aria-valuenow={Math.round(split)}
            onKeyDown={e => {
              if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
              e.preventDefault();
              setSplit(Math.min(70, Math.max(16, split + (e.key === "ArrowUp" ? -4 : 4))));
            }}
            onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)} onDoubleClick={() => setSplit(undefined)}
            onPointerMove={e => {
              if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
              const box = stage.current!.getBoundingClientRect();
              setSplit(Math.min(70, Math.max(16, (e.clientY - box.top) / box.height * 100)));
            }}/>
          <GraphCanvas graph={overlay.graph} states={states} selected={node?.id} viewers={viewers}
            problems={problems} marks={marks} wires={overlay.wires}
            readonly={readOnly} change={change} choose={choose} pin={pin} history={id => choose(id, "history")}
            openPalette={openPalette} undo={editor.undo} redo={editor.redo} fitTick={fitTick}
            layout={() => { change(layoutWorkflowGraph(graph)); setFitTick(v => v + 1); }}/>
        </div>
        <AttemptStrip {...history} label={label} error={attempts.error} disabled={blocked}
          fork={fork => preflight({ range: { scope: "all" }, fork })}/>
      </div>
      {proposal ? <ProposalReview workflow={workflow} proposal={proposal} close={clearReview} decide={decide}
          busy={working} invalid={overlay.error}/> :
        preview ? <RunReview graph={graph} preview={preview} close={clearReview} confirm={confirm} busy={working}
          planning={planning} replan={request => preflight(request, true)}
          stale={workflow.version !== preview.plan.workflowVersion}/> :
        assistant ? <AgentPanel workflow={workflow} worktreeId={worktree.id} selected={node?.id}
          pending={meta.proposals} access={meta.access} refresh={meta.reload} close={clearReview}
          review={p => { setAssistant(false); setProposal(p); }}/> :
        inspectorOpen && <Inspector workflowId={workflowId} graph={graph} node={node} state={historical ? undefined : state}
          frozenNode={snapshot?.node} restore={restore} problem={problems.get(node?.id ?? "")}
          tab={tab} changeTab={setTab} readOnly={readOnly} blockRun={blocked} change={change} select={id => choose(id)}
          inputSource={inputSource} input={goInput} choosePort={port => {
            setSelectedPort(port);
            setFixed(prev => [prev[0], undefined]);
            setCompare(false);
          }} output={output} history={history} pin={pin} plan={plan} compareInputs={setCompare}
          gate={!dirty && !working && !historical && (archived || source?.workflowVersion === workflow.version) ? gate : undefined}
          resolve={resolve} openPalette={openPalette}/>}
    </div>
    <footer className="fg-footer">
      <span className={issue ? "warn" : "ok"}>{issue ? "待配置" : "连接有效"}</span>
      <span>{graph.nodes.length} 个节点 · {graph.edges.length} 条连线</span>
      <span>{branch ? "分支 " + shortId(branch.id) : source && "运行 " + shortId(source.id) + " · " + statusLabel[source.status]}</span>
      {!historical && !reviewOpen && verdicts.length === 1 && <button className={"fg-verdict " + resultTone(verdicts[0])}
        title={verdicts[0].outputPreview} onClick={() => choose(verdicts[0].nodeId)}>{verdicts[0].title} · {resultLabel(verdicts[0])}</button>}
      {!historical && !reviewOpen && snapshots.length > 0 &&
        <span className="attention" title={snapshots.map(n => n.title + " · " + shortId(n.sourceAttemptId)).join("\n")}>
          沿用归档截图 · {snapshots.length}
        </span>}
      <span className="fg-space"/>
      <span className="fg-shortcuts">1 / 2 送屏　 X 交换　 F 适应</span>
      <span title={workflow.filePath}>{dirty ? "草稿" : workflow.filePath ? ".flowgraph" : "仅本机"}</span>
    </footer>
    {palette && <Palette graph={graph} close={() => setPalette(false)} select={locate} add={add} readOnly={readOnly}/>}
  </div>;
}
