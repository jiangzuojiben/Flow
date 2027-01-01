import { useEffect, useMemo, useState } from "react";
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  useNodesInitialized,
  useReactFlow,
  useStore,
  Handle,
  Position,
  MarkerType,
  type Node,
  type Edge,
  type Connection,
  type NodeProps,
} from "@xyflow/react";
import {
  Workflow,
  Play,
  RotateCcw,
  Square,
  Plus,
  Code2,
  GitBranch,
  Terminal,
  Bot,
  ShieldQuestion,
  ScanSearch,
  CheckCircle2,
  XCircle,
  Loader2,
  Clock,
  Save,
  Trash2,
  Sparkles,
  AlertTriangle,
} from "lucide-react";
import type {
  AgentProviderId,
  DecisionGateRecord,
  WorkflowDefinitionRecord,
  WorkflowGraph,
  WorkflowNodeDef,
  WorkflowNodeKind,
  WorkflowNodeRunState,
  WorkflowRunRecord,
  WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { desk, notice, report, show } from "../../workbench/actions";
import { shortcutBlocked } from "../../workbench/shortcuts";
import { useDesk } from "../../workbench/desk";
import { matchShortcut, shortcutLabel } from "../../workbench/keybindings";
import { clearWorkflow, editWorkflow, useWorkflowDrafts } from "../../workbench/workflowDrafts";
import { createReviewGraph } from "@flow/shared";
import { GraphStudio } from "./graph/GraphStudio";
import { OpenCvTemplate } from "./graph/OpenCvTemplate";

interface DagNodeCardData extends Record<string, unknown> {
  label: string;
  kind: WorkflowNodeKind;
  status?: WorkflowNodeRunState["status"];
  worktreeStrategy?: "inherit" | "isolated_child";
  preview?: string;
  selected?: boolean;
}

function FlowDagNode({ data }: NodeProps<Node<DagNodeCardData>>) {
  const status = data.status;
  const borderClass =
    status === "running"
      ? "border-cyan-400 shadow-[0_0_20px_-4px_rgba(34,211,238,0.65)]"
      : status === "waiting_gate"
        ? "border-amber-400 shadow-[0_0_20px_-4px_rgba(251,191,36,0.55)]"
        : status === "completed"
          ? "border-emerald-500/80"
          : status === "failed"
            ? "border-rose-500"
            : "border-slate-700";

  const KindIcon =
    data.kind === "agent_task"
      ? Bot
      : data.kind === "shell_verify"
        ? Terminal
        : data.kind === "decision_gate"
          ? ShieldQuestion
          : Code2;

  return (
    <div
      className={`min-w-[235px] max-w-[270px] rounded-xl border-2 bg-slate-900/95 px-3.5 py-2.5 text-left transition ${borderClass}`}
    >
      <Handle
        type="target"
        position={Position.Top}
        className="!h-2.5 !w-2.5 !border-slate-900 !bg-cyan-400"
      />

      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <KindIcon className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
          <span className="truncate text-xs font-bold text-slate-100">{data.label}</span>
        </div>
        {status === "running" && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-cyan-400" />}
        {status === "waiting_gate" && <ShieldQuestion className="h-3.5 w-3.5 shrink-0 text-amber-400" />}
        {status === "completed" && <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />}
        {status === "failed" && <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />}
        {(!status || status === "pending" || status === "ready") && (
          <Clock className="h-3 w-3 shrink-0 text-slate-500" />
        )}
      </div>

      <div className="mt-1.5 flex items-center gap-1.5">
        <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[9px] uppercase text-slate-300">
          {data.kind === "agent_task" ? "智能体" : data.kind === "shell_verify" ? "命令验证" :
            data.kind === "decision_gate" ? "人工确认" : "代码步骤"}
        </span>
        {data.worktreeStrategy === "isolated_child" && (
          <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[9px] text-cyan-300">
            独立工作树
          </span>
        )}
        {status && (
          <span className="ml-auto font-mono text-[9px] uppercase text-slate-400">{status}</span>
        )}
      </div>

      {data.preview && (
        <div className="mt-1.5 line-clamp-2 rounded bg-slate-950/80 px-2 py-1 font-mono text-[10px] text-slate-400">
          {data.preview}
        </div>
      )}

      <Handle
        type="source"
        position={Position.Bottom}
        className="!h-2.5 !w-2.5 !border-slate-900 !bg-cyan-400"
      />
    </div>
  );
}

const NODE_TYPES = { flowNode: FlowDagNode };

function autoLayoutGraph(
  items: Array<{
    id: string;
    title: string;
    kind: WorkflowNodeKind;
    dependsOn: string[];
    worktreeStrategy?: "inherit" | "isolated_child";
    position?: { x: number; y: number };
    status?: WorkflowNodeRunState["status"];
    preview?: string;
  }>
): { nodes: Node<DagNodeCardData>[]; edges: Edge[] } {
  // Compute topological depth for clean hierarchical DAG layout
  const depthMap = new Map<string, number>();
  const itemMap = new Map(items.map((it) => [it.id, it]));

  const getDepth = (id: string, stack = new Set<string>()): number => {
    if (depthMap.has(id)) return depthMap.get(id)!;
    if (stack.has(id)) return 0;
    stack.add(id);
    const it = itemMap.get(id);
    if (!it || it.dependsOn.length === 0) {
      depthMap.set(id, 0);
      return 0;
    }
    const maxParent = Math.max(...it.dependsOn.map((d) => getDepth(d, stack)));
    depthMap.set(id, maxParent + 1);
    return maxParent + 1;
  };

  const buckets = new Map<number, typeof items>();
  for (const it of items) {
    const d = getDepth(it.id);
    const list = buckets.get(d) ?? [];
    list.push(it);
    buckets.set(d, list);
  }

  const nodes: Node<DagNodeCardData>[] = [];
  for (const [depth, levelItems] of buckets.entries()) {
    levelItems.forEach((it, idx) => {
      const x = it.position?.x ?? (idx - (levelItems.length - 1) / 2) * 310 + 340;
      const y = it.position?.y ?? depth * 150 + 30;
      nodes.push({
        id: it.id,
        type: "flowNode",
        position: { x, y },
        data: {
          label: it.title,
          kind: it.kind,
          status: it.status,
          worktreeStrategy: it.worktreeStrategy,
          preview: it.preview,
        },
      });
    });
  }

  const edges: Edge[] = [];
  for (const it of items) {
    for (const dep of it.dependsOn) {
      const isActive = it.status === "running" || it.status === "completed";
      edges.push({
        id: `${dep}->${it.id}`,
        source: dep,
        target: it.id,
        animated: it.status === "running",
        style: {
          stroke: isActive ? "var(--accent)" : "var(--border-strong)",
          strokeWidth: 2,
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: isActive ? "var(--accent)" : "var(--border-strong)",
        },
      });
    }
  }

  return { nodes, edges };
}

interface WorkflowStudioProps {
  worktree: WorktreeRecord;
  workflows: WorkflowDefinitionRecord[];
  workflowRuns: WorkflowRunRecord[];
  decisionGates: DecisionGateRecord[];
}

function CanvasTools({ graph }: { graph: string }) {
  const width = useStore(s => s.width);
  const height = useStore(s => s.height);
  const ready = useNodesInitialized();
  const { fitView } = useReactFlow();
  useEffect(() => {
    if (!ready || !width || !height) return;
    // Fit on structural/layout changes only. Typing in the inspector or
    // dragging a node should not override the user's zoom and pan.
    const frame = requestAnimationFrame(() => { void fitView({ padding: 0.14, maxZoom: 1.22 }); });
    return () => cancelAnimationFrame(frame);
  }, [graph, ready, width, height, fitView]);
  return <>
    <Background color="var(--border)" gap={20}/>
    <Controls showInteractive={false} fitViewOptions={{ padding: 0.14, maxZoom: 1.22 }}/>
    {width >= 720 && height >= 480 && <MiniMap nodeColor="var(--subtle)" maskColor="color-mix(in srgb, var(--canvas) 70%, transparent)"
      className="!bg-slate-950 !border !border-slate-800" style={{ width: 155, height: 96 }}/>}
  </>;
}

export function WorkflowStudio({
  worktree,
  workflows,
  workflowRuns,
  decisionGates,
}: WorkflowStudioProps) {
  const { dispatchCommand, selectWorktree, setActiveNav, snapshot } = useFlowStore();
  const saveKey = useDesk(s => shortcutLabel("save", s.prefs.shortcuts));

  const projectWorkflows = useMemo(
    () => workflows.filter((w) => w.projectId === worktree.projectId),
    [workflows, worktree.projectId]
  );

  const projectRuns = useMemo(
    () => workflowRuns.filter((r) => r.projectId === worktree.projectId),
    [workflowRuns, worktree.projectId]
  );

  const drafts = useWorkflowDrafts(s => s.drafts);
  const pending = projectWorkflows.find(w => drafts[w.id]);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | null>(
    pending?.id ?? projectRuns[0]?.workflowId ?? projectWorkflows[0]?.id ?? null
  );
  const [selectedRunId, setSelectedRunId] = useState<string | null>(pending ? null : projectRuns[0]?.id ?? null);
  const [viewMode, setViewMode] = useState<"canvas" | "editor">(
    (pending || !projectRuns.length) && (pending ?? projectWorkflows[0])?.kind === "ts_code" ? "editor" : "canvas"
  );
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  // Local editable drafts for active workflow definition
  const activeWorkflow =
    projectWorkflows.find((w) => w.id === selectedWorkflowId) ?? projectWorkflows[0] ?? null;
  const activeRun = projectRuns.find((r) => r.id === selectedRunId) ?? null;

  const edited = activeWorkflow && drafts[activeWorkflow.id];
  const stale = edited && edited.version !== activeWorkflow?.version;
  const draftName = edited?.name ?? activeWorkflow?.name ?? "";
  const draftTs = edited?.source ?? activeWorkflow?.tsSource ?? "";
  const draftNodes = edited?.nodes ?? activeWorkflow?.nodes ?? [];
  const setDraftName = (name: string) => activeWorkflow && editWorkflow(activeWorkflow, { name });
  const setDraftTs = (source: string) => activeWorkflow && editWorkflow(activeWorkflow, { source });
  const setDraftNodes = (change: (nodes: WorkflowNodeDef[]) => WorkflowNodeDef[]) => {
    if (!activeWorkflow) return;
    const current = useWorkflowDrafts.getState().drafts[activeWorkflow.id]?.nodes ?? draftNodes;
    editWorkflow(activeWorkflow, { nodes: change(current) });
  };
  const [saving, setSaving] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [openCv, setOpenCv] = useState(false);
  const visual = activeWorkflow?.kind === "graph_v2" && Boolean(activeWorkflow.graph) &&
    (!activeRun || activeRun.workflowId === activeWorkflow.id);
  const createGraph = async (graph: WorkflowGraph, name: string) => {
    const { workflow } = await dispatchCommand({
      type: "workflow.save", projectId: worktree.projectId, kind: "graph_v2", name, graph,
    });
    setSelectedWorkflowId(workflow.id);
    setSelectedRunId(null);
    setLibraryOpen(false);
  };
  const blankGraph = () => report(createGraph({ schemaVersion: 2, nodes: [], edges: [] }, "节点工作流 " + (projectWorkflows.length + 1)));
  const reviewExample = () => report(createGraph(createReviewGraph(), "变更验收"));

  // Build React Flow graph either from live activeRun OR from activeWorkflow definition
  const graphData = useMemo(() => {
    if (activeRun) {
      const defNodeMap = new Map(
        (workflows.find((w) => w.id === activeRun.workflowId && w.version === activeRun.workflowVersion)?.nodes ?? [])
          .map((n) => [n.id, n])
      );
      return autoLayoutGraph(
        activeRun.nodes.map((n) => ({
          id: n.nodeId,
          title: n.title,
          kind: n.kind,
          dependsOn: n.dependsOn,
          worktreeStrategy: n.worktreeStrategy,
          position: defNodeMap.get(n.nodeId)?.position,
          status: n.status,
          preview: n.error ? `Error: ${n.error}` : n.outputPreview,
        }))
      );
    }
    if (activeWorkflow && activeWorkflow.kind === "json_dag") {
      return autoLayoutGraph(
        draftNodes.map((n) => ({
          id: n.id,
          title: n.title,
          kind: n.kind,
          dependsOn: n.dependsOn,
          worktreeStrategy: n.worktreeStrategy,
          position: n.position,
          preview: n.config.command || n.config.prompt || n.config.question,
        }))
      );
    }
    return { nodes: [], edges: [] };
  }, [activeRun, activeWorkflow, draftNodes, workflows]);

  // Controlled nodes need to retain their dimensions after a metadata edit.
  // Otherwise React Flow can't refit the graph when the inspector changes width.
  // Measurements belong to this canvas only and must not dirty the saved DAG.
  const [measured, setMeasured] = useState(new Map<string, { width: number; height: number }>());
  const canvasNodes = useMemo(() => graphData.nodes.map(node => ({
    ...node, measured: measured.get(node.id),
  })), [graphData.nodes, measured]);

  const activeRunWaitingGate = useMemo(() => {
    if (!activeRun || activeRun.status !== "waiting_gate") return null;
    const gateNode = activeRun.nodes.find((n) => n.status === "waiting_gate" && n.gateId);
    if (!gateNode?.gateId) return null;
    return decisionGates.find((g) => g.id === gateNode.gateId && g.status === "needs_you") ?? null;
  }, [activeRun, decisionGates]);

  const handleSeedTemplates = async () => {
    const res = await dispatchCommand({
      type: "workflow.seedTemplates",
      projectId: worktree.projectId,
    });
    if (res.workflows[0]) {
      setSelectedWorkflowId(res.workflows[0].id);
      setSelectedRunId(null);
    }
  };

  const handleCreateBlank = async (kind: "json_dag" | "ts_code") => {
    const res = await dispatchCommand({
      type: "workflow.save",
      projectId: worktree.projectId,
      name: kind === "json_dag" ? `工作流 ${projectWorkflows.length + 1}` : `workflow-${projectWorkflows.length + 1}.ts`,
      kind,
      nodes:
        kind === "json_dag"
          ? [
              {
                id: "step_1",
                title: "分析代码",
                kind: "agent_task",
                dependsOn: [],
                worktreeStrategy: "inherit",
                config: { providerId: "mock", policy: "plan_readonly", prompt: "检查当前项目的结构和代码。" },
              },
              {
                id: "verify_1",
                title: "运行测试",
                kind: "shell_verify",
                dependsOn: ["step_1"],
                worktreeStrategy: "inherit",
                config: { command: "npm test" },
              },
            ]
          : undefined,
    });
    setSelectedWorkflowId(res.workflow.id);
    setSelectedRunId(null);
    setViewMode(kind === "ts_code" ? "editor" : "canvas");
  };

  const handleSaveActive = async () => {
    if (!activeWorkflow || !edited || saving || stale) return;
    setSaving(true);
    try {
      const { workflow } = await dispatchCommand({
        type: "workflow.save",
        id: activeWorkflow.id,
        expectedVersion: edited.version,
        projectId: activeWorkflow.projectId,
        name: draftName.trim() || activeWorkflow.name,
        description: activeWorkflow.description,
        kind: activeWorkflow.kind,
        nodes: activeWorkflow.kind === "json_dag" ? draftNodes : undefined,
        graph: activeWorkflow.kind === "graph_v2" ? edited.graph : undefined,
        tsSource: activeWorkflow.kind === "ts_code" ? draftTs : undefined,
      });
      clearWorkflow(workflow.id, { draft: edited, version: workflow.version });
      if (workflow.kind === "graph_v2") setSelectedRunId(null);
      notice(workflow.validationError ? "已保存，请修正校验错误后再运行" :
        !workflow.filePath ? "已保存在 Flow 中，未能写入项目目录" :
        activeWorkflow.filePath && activeWorkflow.filePath !== workflow.filePath ?
          "已保留原文件，另存到 " + workflow.filePath : "已保存工作流 · " + workflow.name);
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    const save = (e: KeyboardEvent) => {
      if (matchShortcut(e, "editor", desk().prefs.shortcuts) !== "save" ||
        shortcutBlocked(e) || document.querySelector(".floating-terminal:focus-within")) return;
      e.preventDefault();
      if (!e.repeat && (!activeRun || visual && activeRun.workflowVersion === activeWorkflow?.version)) report(handleSaveActive());
    };
    window.addEventListener("keydown", save);
    return () => window.removeEventListener("keydown", save);
  });

  const handleRunWorkflow = async () => {
    if (!activeWorkflow || edited || saving) return;
    const res = await dispatchCommand({
      type: "workflow.run.start",
      workflowId: activeWorkflow.id,
      expectedVersion: activeWorkflow.version,
      worktreeId: worktree.id,
      input: { target: worktree.branch },
    });
    setSelectedRunId(res.run.id);
    setViewMode("canvas");
  };

  const handleConnect = (conn: Connection) => {
    if (!conn.source || !conn.target || conn.source === conn.target || activeRun) return;
    setDraftNodes((prev) =>
      prev.map((n) =>
        n.id === conn.target && !n.dependsOn.includes(conn.source!)
          ? { ...n, dependsOn: [...n.dependsOn, conn.source!] }
          : n
      )
    );
  };

  const handleAddDagNode = (kind: WorkflowNodeKind) => {
    let idx = draftNodes.length + 1;
    while (draftNodes.some(node => node.id === `${kind}_${idx}`)) idx++;
    const id = `${kind}_${idx}`;
    const lastId = draftNodes[draftNodes.length - 1]?.id;
    const newNode: WorkflowNodeDef = {
      id,
      title:
        kind === "agent_task"
          ? `智能体任务 ${idx}`
          : kind === "shell_verify"
            ? `命令验证 ${idx}`
            : `人工确认 ${idx}`,
      kind,
      dependsOn: lastId ? [lastId] : [],
      worktreeStrategy: kind === "agent_task" ? "isolated_child" : "inherit",
      config:
        kind === "agent_task"
          ? { providerId: "mock", policy: "worktree_write", prompt: "完成当前任务。" }
          : kind === "shell_verify"
            ? { command: "npm test" }
            : { question: "请记录本轮评审意见。", choices: ["通过", "需要改进"] },
    };
    setDraftNodes((prev) => [...prev, newNode]);
    setSelectedNodeId(id);
  };

  const inspectedRunNode =
    activeRun && selectedNodeId
      ? activeRun.nodes.find((n) => n.nodeId === selectedNodeId) ?? null
      : null;

  const inspectedDraftNode =
    !activeRun && selectedNodeId
      ? draftNodes.find((n) => n.id === selectedNodeId) ?? null
      : null;

  return (
    <div className={visual ? "fg-host" : "flex flex-1 overflow-hidden bg-[var(--canvas)]"}>
      {openCv && <OpenCvTemplate key={worktree.id} worktreeId={worktree.id} close={() => setOpenCv(false)} create={createGraph}/>}
      {/* Left Rail: Definitions + Runs */}
      {visual && libraryOpen && <button className="fg-dismiss" aria-label="关闭工作流列表" onClick={() => setLibraryOpen(false)}/>}
      {(!visual || libraryOpen) && <aside className="flex w-56 shrink-0 flex-col border-r border-slate-800/80 bg-slate-950/80">
        <div className="border-b border-slate-800/80 p-3">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
              工作流
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => report(handleCreateBlank("json_dag"))}
                className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-cyan-300 hover:bg-slate-700"
                title="新建声明式 JSON DAG 工作流"
              >
                + DAG
              </button>
              <button
                type="button"
                onClick={() => report(handleCreateBlank("ts_code"))}
                className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-purple-300 hover:bg-slate-700"
                title="新建 TypeScript 工作流"
              >
                + .ts
              </button>
            </div>
          </div>

          <div className="fg-new">
            <button onClick={blankGraph}><Plus size={13}/>新建节点图</button>
            <button onClick={reviewExample}>验收示例</button>
            <button className="fg-new-cv" onClick={() => setOpenCv(true)}><ScanSearch size={14}/>OpenCV 自动验收</button>
          </div>
        </div>

        {/* Definitions List */}
        <div className="max-h-[46%] overflow-y-auto border-b border-slate-800/80 p-2 space-y-1">
          {projectWorkflows.map((wf) => {
            const active = activeWorkflow?.id === wf.id && !activeRun;
            return (
              <div
                key={wf.id}
                onClick={() => {
                  setSelectedWorkflowId(wf.id);
                  setLibraryOpen(false);
                  setSelectedRunId(null);
                  setSelectedNodeId(null);
                  setViewMode(wf.kind === "ts_code" ? "editor" : "canvas");
                }}
                className={`group flex cursor-pointer items-start justify-between rounded-lg px-2.5 py-2 text-xs transition ${
                  active
                    ? "bg-cyan-500/15 text-cyan-100 ring-1 ring-cyan-500/35"
                    : "text-slate-300 hover:bg-slate-900"
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`rounded px-1 py-0.2 font-mono text-[9px] font-bold ${
                        wf.kind === "ts_code"
                          ? "bg-purple-500/20 text-purple-300"
                          : "bg-cyan-500/20 text-cyan-300"
                      }`}
                    >
                      {wf.kind === "ts_code" ? ".TS" : wf.kind === "graph_v2" ? "节点图" : "DAG"}
                    </span>
                    <span className="truncate font-semibold">{drafts[wf.id]?.name || wf.name}</span>
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 text-[10px] text-slate-500">
                    <span>v{wf.version}</span>
                    {drafts[wf.id] && <span>未保存</span>}
                    {wf.validationError && (
                      <span className="text-rose-400">{wf.kind === "graph_v2" ? "待配置" : "语法错误"}</span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    show({
                      type: "confirm", title: "删除工作流？", accept: "删除工作流", message: wf.name,
                      run: async () => { await dispatchCommand({ type: "workflow.delete", workflowId: wf.id }); },
                    });
                  }}
                  className="hidden rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300 group-hover:block"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            );
          })}
        </div>

        {/* Runs History */}
        <div className="flex flex-1 flex-col overflow-hidden">
          <div className="px-3 py-2 text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
            运行记录 ({projectRuns.length})
          </div>
          <div className="flex-1 overflow-y-auto px-2 pb-2 space-y-1">
            {projectRuns.length === 0 ? (
              <div className="px-2 py-3 text-[11px] text-slate-500">
                运行工作流后，可在这里查看进度或恢复已暂停的任务。
              </div>
            ) : (
              projectRuns.map((run) => {
                const isSelected = activeRun?.id === run.id;
                return (
                  <div
                    key={run.id}
                    onClick={() => {
                      setSelectedRunId(run.id);
                      setSelectedWorkflowId(run.workflowId);
                      setLibraryOpen(false);
                      setSelectedNodeId(null);
                      setViewMode("canvas");
                    }}
                    className={`cursor-pointer rounded-lg border px-2.5 py-2 text-xs transition ${
                      isSelected
                        ? "border-cyan-500/50 bg-slate-900 text-slate-100"
                        : "border-slate-800/70 bg-slate-950/60 text-slate-400 hover:border-slate-700"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate font-semibold">{run.title}</span>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] uppercase font-bold ${
                          run.status === "completed"
                            ? "bg-emerald-500/20 text-emerald-300"
                            : run.status === "waiting_gate"
                              ? "bg-amber-500/20 text-amber-300"
                              : run.status === "running"
                                ? "bg-cyan-500/20 text-cyan-300"
                                : "bg-rose-500/20 text-rose-300"
                        }`}
                      >
                        {run.status}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[10px] text-slate-500">
                      <span>{run.workflowKind === "ts_code" ? ".ts DSL" : run.workflowKind === "graph_v2" ? "节点图" : "JSON DAG"}{run.workflowVersion && ` · v${run.workflowVersion}`}</span>
                      <span>{new Date(run.createdAt).toLocaleTimeString()}</span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </aside>}

      {/* Center Stage: Header + Inline Gate Banner + Canvas/Editor */}
      {visual && activeWorkflow ? <GraphStudio key={activeWorkflow.id + ":" + worktree.id} workflow={activeWorkflow} worktree={worktree}
        runs={projectRuns.filter(r => r.workflowId === activeWorkflow.id && r.worktreeId === worktree.id)} run={activeRun}
        selectRun={setSelectedRunId} gates={decisionGates} openLibrary={() => setLibraryOpen(true)}
        save={handleSaveActive} saving={saving}/> : <div className="flex flex-1 flex-col overflow-hidden">
        {activeWorkflow ? (
          <>
            {/* Studio Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 bg-slate-950/80 px-4 py-2">
              <div className="flex flex-1 items-center gap-2 min-w-0">
                <Workflow className="h-4 w-4 text-cyan-400" />
                <span className="truncate shrink-0 max-w-52 text-sm font-bold text-slate-100">
                  {activeRun ? activeRun.title : activeWorkflow.name}
                </span>
                <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                  {activeRun
                    ? `${activeRun.workflowVersion ? "v" + activeRun.workflowVersion : "运行"} · ${activeRun.status}`
                    : `v${activeWorkflow.version}`}
                </span>
                {activeWorkflow.filePath && (
                  <span className="hidden xl:inline truncate font-mono text-[10px] text-slate-500">
                    {activeWorkflow.filePath}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                {/* Switch between Visual DAG Canvas and Definition Editor */}
                <div className="flex items-center rounded-lg border border-slate-800 bg-slate-900 p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setViewMode("canvas")}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                      viewMode === "canvas"
                        ? "bg-cyan-500 text-slate-950 font-semibold"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    DAG 画布
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedRunId(null);
                      setViewMode("editor");
                    }}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                      viewMode === "editor"
                        ? "bg-cyan-500 text-slate-950 font-semibold"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    {activeWorkflow.kind === "ts_code" ? ".ts 代码编辑" : "节点编辑"}
                  </button>
                </div>

                {activeRun && activeRun.status === "paused" && (
                  <button
                    type="button"
                    onClick={() =>
                      report(dispatchCommand({ type: "workflow.run.resume", runId: activeRun.id }))
                    }
                    className="flex items-center gap-1 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>断点续跑</span>
                  </button>
                )}

                {activeRun &&
                  (activeRun.status === "running" || activeRun.status === "waiting_gate" || activeRun.status === "paused") && (
                    <button
                      type="button"
                      onClick={() =>
                        report(dispatchCommand({ type: "workflow.run.cancel", runId: activeRun.id }))
                      }
                      className="flex items-center gap-1 rounded-lg bg-rose-500/85 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
                    >
                      <Square className="h-3 w-3 fill-current" />
                      <span>取消</span>
                    </button>
                  )}

                <button
                  type="button"
                  disabled={Boolean(activeWorkflow.validationError || edited || saving)}
                  title={edited ? "请先保存工作流" : activeWorkflow.validationError}
                  onClick={() => report(handleRunWorkflow())}
                  className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  <span>运行工作流</span>
                </button>
              </div>
            </div>

            {activeRun?.error && <div role="status" className="workflow-dirty error-text">{activeRun.error}</div>}
            {activeRun?.workflowVersion && activeRun.workflowVersion !== activeWorkflow.version && (
              <div className="workflow-dirty">
                本次运行使用 v{activeRun.workflowVersion}。已保存的 v{activeWorkflow.version} 只用于新运行。
              </div>
            )}
            {!activeRun && edited && <div className="workflow-dirty">
              <span>{stale ? "版本已更新。请保留需要的内容，再载入最新版本。" :
                "有未保存的修改，" + (saveKey ? "按 " + saveKey + " " : "") + "保存后可运行。"}</span>
              <span className="spacer"/>
              <button type="button" className="secondary" disabled={saving} onClick={() => show({
                type: "confirm", title: "放弃工作流修改？", message: "将恢复到上次保存的版本。",
                accept: "放弃修改", run: () => clearWorkflow(activeWorkflow.id),
              })}>{stale ? "载入最新版本" : "放弃修改"}</button>
            </div>}
            {!activeRun && !edited && activeWorkflow.kind === "json_dag" && activeWorkflow.validationError &&
              <div className="workflow-dirty error-text">{activeWorkflow.validationError}</div>}

            {/* Inline Needs You Decision Gate Banner */}
            {activeRunWaitingGate && (
              <div className="border-b border-amber-500/40 bg-amber-950/35 px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2 text-xs font-bold text-amber-300">
                      <ShieldQuestion className="h-4 w-4" />
                      <span>等待确认 · {activeRunWaitingGate.title}</span>
                    </div>
                    <p className="mt-1 text-xs text-amber-100/90">{activeRunWaitingGate.question}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {activeRunWaitingGate.options.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() =>
                          report(dispatchCommand({
                            type: "gate.resolve",
                            gateId: activeRunWaitingGate.id,
                            optionId: opt.id,
                          }))
                        }
                        className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                          opt.recommended
                            ? "bg-amber-400 text-slate-950 hover:bg-amber-300"
                            : "border border-amber-500/40 bg-slate-900 text-amber-200 hover:bg-amber-500/20"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Main View: React Flow Canvas OR Code/Node Editor */}
            <div className="flex flex-1 overflow-hidden">
              {viewMode === "canvas" ? (
                <div className="relative flex flex-col flex-1 min-w-0">
                  {!activeRun && activeWorkflow.kind === "json_dag" && (
                    <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-800 bg-slate-950/90 px-3 py-2">
                      <button
                        type="button"
                        onClick={() => handleAddDagNode("agent_task")}
                        className="flex items-center gap-1 rounded-lg bg-slate-800 px-2.5 py-1 text-[11px] text-cyan-300 hover:bg-slate-700"
                      >
                        <Plus className="h-3 w-3" />
                        <span>智能体任务</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleAddDagNode("shell_verify")}
                        className="flex items-center gap-1 rounded-lg bg-slate-800 px-2.5 py-1 text-[11px] text-emerald-300 hover:bg-slate-700"
                      >
                        <Plus className="h-3 w-3" />
                        <span>Shell 验证</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleAddDagNode("decision_gate")}
                        className="flex items-center gap-1 rounded-lg bg-slate-800 px-2.5 py-1 text-[11px] text-amber-300 hover:bg-slate-700"
                      >
                        <Plus className="h-3 w-3" />
                        <span>人工确认</span>
                      </button>
                      <button
                        type="button"
                        disabled={saving || !edited || !!stale}
                        onClick={() => report(handleSaveActive())}
                        className="flex items-center gap-1 rounded-lg bg-cyan-500 px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:bg-cyan-400"
                      >
                        <Save className="h-3 w-3" />
                        <span>保存 DAG</span>
                      </button>
                    </div>
                  )}

                  {graphData.nodes.length === 0 ? (
                    <div className="flex h-full flex-col items-center justify-center p-6 text-center">
                      <Code2 className="h-9 w-9 text-purple-400" />
                      <h3 className="mt-3 text-sm font-semibold text-slate-100">
                        {activeWorkflow.kind === "ts_code"
                          ? "运行后将在这里显示每个步骤"
                          : "画布暂无节点"}
                      </h3>
                      <p className="mt-1.5 max-w-md text-xs text-slate-400">
                        你可以先编辑代码。点击「运行工作流」后，Flow 会记录每个步骤的执行结果。
                      </p>
                    </div>
                  ) : (
                    <div className="relative flex-1 min-h-0"><ReactFlow
                      nodes={canvasNodes}
                      edges={graphData.edges}
                      nodeTypes={NODE_TYPES}
                      onConnect={handleConnect}
                      nodesDraggable={!activeRun}
                      nodesConnectable={!activeRun}
                      deleteKeyCode={null}
                      onNodesChange={changes => {
                        const positions = new Map<string, { x: number; y: number }>();
                        const sizes = new Map(measured);
                        for (const change of changes) {
                          if (change.type === "dimensions" && change.dimensions) sizes.set(change.id, change.dimensions);
                          if (change.type === "position" && change.position) positions.set(change.id, change.position);
                        }
                        if ([...sizes].some(([id, size]) => size.width !== measured.get(id)?.width ||
                          size.height !== measured.get(id)?.height)) setMeasured(sizes);
                        if (activeRun) return;
                        if (positions.size) setDraftNodes(nodes => nodes.map(node =>
                          positions.has(node.id) ? { ...node, position: positions.get(node.id) } : node));
                      }}
                      onPaneClick={() => setSelectedNodeId(null)}
                      onEdgeDoubleClick={(_, edge) => {
                        if (activeRun) return;
                        setDraftNodes(nodes => nodes.map(node => node.id !== edge.target ? node :
                          { ...node, dependsOn: node.dependsOn.filter(dep => dep !== edge.source) }));
                      }}
                      onNodeClick={(_ev, node) => setSelectedNodeId(node.id)}
                      fitView
                      fitViewOptions={{ padding: 0.14, maxZoom: 1.22 }}
                      minZoom={0.1}
                      className="bg-[var(--canvas)]"
                    >
                      <CanvasTools graph={(activeRun?.id ?? activeWorkflow.id) + ":" + graphData.nodes.map(n => n.id).join(",")}/>
                    </ReactFlow></div>
                  )}
                </div>
              ) : activeWorkflow.kind === "ts_code" ? (
                /* T3 Code Style .ts Workflow Editor */
                <div className="flex flex-1 flex-col overflow-hidden p-4">
                  <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        aria-label="工作流名称" value={draftName}
                        onChange={(e) => setDraftName(e.target.value)}
                        className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1 text-xs font-semibold text-slate-100 focus:border-cyan-500 focus:outline-none"
                      />
                      {activeWorkflow.validationError && !edited ? (
                        <span className="inline-flex items-center gap-1 rounded bg-rose-500/15 px-2 py-1 text-[11px] text-rose-300">
                          <AlertTriangle className="h-3.5 w-3.5" />
                          <span>{activeWorkflow.validationError}</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-1 text-[11px] text-emerald-300">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          <span>{edited ? "保存后校验" : "校验通过"}</span>
                        </span>
                      )}
                    </div>

                    <button
                      type="button"
                      disabled={saving || !edited || !!stale}
                      onClick={() => report(handleSaveActive())}
                      className="flex items-center gap-1.5 rounded-lg bg-cyan-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
                    >
                      <Save className="h-3.5 w-3.5" />
                      <span>{saving ? "保存中..." : "保存并校验 .ts"}</span>
                    </button>
                  </div>

                  <textarea
                    aria-label="工作流代码"
                    value={draftTs}
                    onChange={(e) => setDraftTs(e.target.value)}
                    spellCheck={false}
                    className="flex-1 resize-none rounded-xl border border-slate-800 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-cyan-100 focus:border-cyan-500/60 focus:outline-none"
                  />
                </div>
              ) : (
                /* JSON DAG Raw / Structured Editor */
                <div className="flex flex-1 flex-col overflow-hidden p-4">
                  <div className="mb-2.5 flex items-center justify-between">
                    <input
                      type="text"
                      aria-label="工作流名称" value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                      className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1 text-xs font-semibold text-slate-100"
                    />
                    <button
                      type="button"
                      disabled={saving || !edited || !!stale}
                      onClick={() => report(handleSaveActive())}
                      className="flex items-center gap-1 rounded-lg bg-cyan-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950"
                    >
                      <Save className="h-3.5 w-3.5" />
                      <span>保存 JSON DAG</span>
                    </button>
                  </div>
                  <pre className="flex-1 overflow-auto rounded-xl border border-slate-800 bg-slate-950 p-4 font-mono text-xs text-emerald-200">
                    {JSON.stringify(draftNodes, null, 2)}
                  </pre>
                </div>
              )}

              {/* Right Node Inspector Drawer */}
              {(inspectedRunNode || inspectedDraftNode) && (
                <aside className="flex w-72 shrink-0 flex-col border-l border-slate-800/80 bg-slate-950/90 p-4 overflow-y-auto">
                  {inspectedRunNode ? (
                    <div className="space-y-3 text-xs">
                      <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                        <h3 className="font-bold text-slate-100">{inspectedRunNode.title}</h3>
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] uppercase text-cyan-300">
                          {inspectedRunNode.status}
                        </span>
                      </div>

                      {inspectedRunNode.worktreeId && (
                        <button
                          type="button"
                          onClick={() => {
                            selectWorktree(inspectedRunNode.worktreeId!);
                            desk().showPanel("diff", false);
                          }}
                          className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-cyan-500/15 px-3 py-2 text-xs font-medium text-cyan-300 ring-1 ring-cyan-500/30 hover:bg-cyan-500/25"
                        >
                          <GitBranch className="h-3.5 w-3.5" />
                          <span>在工作区查看文件变更</span>
                        </button>
                      )}

                      {inspectedRunNode.error && (
                        <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 p-2.5 text-rose-200">
                          {inspectedRunNode.error}
                        </div>
                      )}

                      <div>
                        <div className="mb-1 text-[11px] font-semibold text-slate-400">
                          Checkpoint 持久化产物 (SQLite Journal)
                        </div>
                        <pre className="max-h-96 overflow-auto rounded-lg bg-slate-900 p-2.5 font-mono text-[11px] text-slate-300">
                          {JSON.stringify(inspectedRunNode.output ?? inspectedRunNode.outputPreview ?? null, null, 2)}
                        </pre>
                      </div>
                    </div>
                  ) : inspectedDraftNode ? (
                    <div className="space-y-3 text-xs">
                      <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                        <h3 className="font-bold text-slate-100">编辑节点 · {inspectedDraftNode.id}</h3>
                        <button
                          type="button"
                          onClick={() => {
                            setDraftNodes((prev) =>
                              prev
                                .filter((n) => n.id !== inspectedDraftNode.id)
                                .map((n) => ({
                                  ...n,
                                  dependsOn: n.dependsOn.filter((d) => d !== inspectedDraftNode.id),
                                }))
                            );
                            setSelectedNodeId(null);
                          }}
                          className="rounded p-1 text-rose-400 hover:bg-rose-500/20"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      <div>
                        <label className="block text-[11px] text-slate-400">节点标题</label>
                        <input
                          type="text"
                          aria-label="节点标题"
                          value={inspectedDraftNode.title}
                          onChange={(e) =>
                            setDraftNodes((prev) =>
                              prev.map((n) =>
                                n.id === inspectedDraftNode.id ? { ...n, title: e.target.value } : n
                              )
                            )
                          }
                          className="mt-1 w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100"
                        />
                      </div>

                      {inspectedDraftNode.kind === "agent_task" && (
                        <>
                          <div>
                            <label className="block text-[11px] text-slate-400">智能体</label>
                            <select
                              value={inspectedDraftNode.config.providerId || "mock"}
                              onChange={(e) =>
                                setDraftNodes((prev) =>
                                  prev.map((n) =>
                                    n.id === inspectedDraftNode.id
                                      ? {
                                          ...n,
                                          config: {
                                            ...n.config,
                                            providerId: e.target.value as AgentProviderId,
                                          },
                                        }
                                      : n
                                  )
                                )
                              }
                              className="mt-1 w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100"
                            >
                              {snapshot.installedAgents.filter(a => ["mock", "claude", "codex", "gemini"].includes(a.providerId) &&
                                (a.enabled !== false || a.providerId === inspectedDraftNode.config.providerId)).map(a =>
                                <option key={a.providerId} value={a.providerId} disabled={!a.installed || a.enabled === false}>
                                  {a.providerId === "mock" ? "Flow Mock" : a.displayName}
                                </option>)}
                            </select>
                          </div>

                          <div>
                            <label className="block text-[11px] text-slate-400">工作区隔离方式</label>
                            <select
                              value={inspectedDraftNode.worktreeStrategy || "inherit"}
                              onChange={(e) =>
                                setDraftNodes((prev) =>
                                  prev.map((n) =>
                                    n.id === inspectedDraftNode.id
                                      ? {
                                          ...n,
                                          worktreeStrategy: e.target.value as "inherit" | "isolated_child",
                                        }
                                      : n
                                  )
                                )
                              }
                              className="mt-1 w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100"
                            >
                              <option value="inherit">复用当前 Worktree</option>
                              <option value="isolated_child">自动派生隔离子 Worktree</option>
                            </select>
                          </div>

                          <div>
                            <label className="block text-[11px] text-slate-400">任务说明</label>
                            <textarea
                              rows={4}
                              value={inspectedDraftNode.config.prompt || ""}
                              onChange={(e) =>
                                setDraftNodes((prev) =>
                                  prev.map((n) =>
                                    n.id === inspectedDraftNode.id
                                      ? { ...n, config: { ...n.config, prompt: e.target.value } }
                                      : n
                                  )
                                )
                              }
                              className="mt-1 w-full rounded border border-slate-700 bg-slate-900 p-2 text-xs text-slate-100"
                            />
                          </div>
                        </>
                      )}

                      {inspectedDraftNode.kind === "shell_verify" && (
                        <div>
                          <label className="block text-[11px] text-slate-400">Shell 验收命令</label>
                          <input
                            type="text"
                            value={inspectedDraftNode.config.command || "npm test"}
                            onChange={(e) =>
                              setDraftNodes((prev) =>
                                prev.map((n) =>
                                  n.id === inspectedDraftNode.id
                                    ? { ...n, config: { ...n.config, command: e.target.value } }
                                    : n
                                )
                              )
                            }
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-emerald-300"
                          />
                        </div>
                      )}

                      {inspectedDraftNode.kind === "decision_gate" && (
                        <div>
                          <label className="block text-[11px] text-slate-400">人工决策问题</label>
                          <textarea
                            rows={3}
                            value={inspectedDraftNode.config.question || ""}
                            onChange={(e) =>
                              setDraftNodes((prev) =>
                                prev.map((n) =>
                                  n.id === inspectedDraftNode.id
                                    ? { ...n, config: { ...n.config, question: e.target.value } }
                                    : n
                                )
                              )
                            }
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-900 p-2 text-xs text-slate-100"
                          />
                        </div>
                      )}
                    </div>
                  ) : null}
                </aside>
              )}
            </div>
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
            <Workflow className="h-10 w-10 text-cyan-400" />
            <h3 className="mt-3 text-sm font-bold text-slate-100">
              创建第一个工作流
            </h3>
            <p className="mt-2 max-w-md text-xs leading-relaxed text-slate-400">
              从节点图开始，连接输入、检查、报告与人工复核。验收示例可在本机运行，无需配置模型。
            </p>
            <div className="fg-new">
              <button onClick={reviewExample}><Workflow size={14}/>打开变更验收示例</button>
              <button onClick={() => setOpenCv(true)}><ScanSearch size={14}/>使用 OpenCV 自动验收模板</button>
              <button onClick={blankGraph}>空白节点图</button>
            </div>
            <button
              type="button"
              onClick={() => report(handleSeedTemplates())}
              className="mt-4 flex items-center gap-1.5 rounded-lg bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
            >
              <Sparkles className="h-4 w-4" />
              <span>加载示例工作流</span>
            </button>
          </div>
        )}
      </div>}
    </div>
  );
}
