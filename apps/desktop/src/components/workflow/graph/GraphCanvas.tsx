import { memo, useEffect, useMemo, useState } from "react";
import { Thumbnail } from "./ArtifactSession";
import {
  Background, BackgroundVariant, ConnectionLineType, Handle, Position, ReactFlow, useNodesInitialized, useReactFlow,
  useStore, type Connection, type Edge, type Node, type NodeProps, type XYPosition,
} from "@xyflow/react";
import { AlertCircle, Check, Clock3, History, LockKeyhole, Minus, Network, Plus, Redo2, Scan, Undo2, ZoomIn } from "lucide-react";
import {
  compileWorkflowGraph, edgeFrom, edgeTo, nodeLabel, nodeSpec, workflowEdgeKey, workflowTypeKey, type WorkflowEdge,
  type WorkflowGraph, type WorkflowGraphNode, type WorkflowNodeRunState, type WorkflowPort,
} from "@flow/shared";
import {
  attemptOf, conditionText, nodeIcon, nodeSummary, nodeTone, portTone, resultLabel, resultTone,
  shortId, type Side, type ViewerBinding,
} from "./presentation";

type Tile = Node<{
  node: WorkflowGraphNode; label: string; run?: WorkflowNodeRunState; issue?: string; mark?: string;
  sides: boolean[]; history: (id: string) => void; pin: (id: string, side: Side) => void;
}, "station">;
const CONTROL_IN = "wait", CONTROL_OUT = "then";
const dataIn = (key: string) => "i:" + key, dataOut = (key: string) => "o:" + key;

function Port({ port, side, top }: { port: WorkflowPort; side: "source" | "target"; top: number }) {
  const input = side === "target";
  const label = (input ? "输入" : "输出") + " · " + port.label + " · " + workflowTypeKey(port.type);
  return <Handle type={side} position={input ? Position.Left : Position.Right} id={input ? dataIn(port.key) : dataOut(port.key)}
    className={"fg-port fg-" + portTone(port.type.id)} title={label} aria-label={label} style={{ top }}/>;
}

const GraphTile = memo(function GraphTile({ data, selected }: NodeProps<Tile>) {
  const { node, label, run, issue, sides, mark } = data;
  const spec = nodeSpec(node.type);
  const Icon = nodeIcon(node);
  const frame = run?.artifacts?.find(a => workflowTypeKey(a.type) === "flow.image@1");
  const glyph = <Icon size={25} strokeWidth={1.6}/>;
  const tone = resultTone(run);
  const attemptId = attemptOf(run);
  const summary = issue || mark || run?.error || run?.outputPreview || nodeSummary(node);
  const StateIcon = issue || tone === "danger" || tone === "warn" && run?.status !== "waiting_gate" ? AlertCircle :
    run?.status === "waiting_gate" ? LockKeyhole : run?.status === "completed" ? Check : Clock3;
  const handles = (ports: WorkflowPort[], side: "source" | "target") => ports.map((p, i) =>
    <Port key={p.key} port={p} side={side} top={64 * (i + 1) / (ports.length + 1)}/>);
  return <div className={["fg-tile", "fg-" + nodeTone(node), selected && "is-selected", mark && "is-marked",
    run?.status === "running" && "is-running"].filter(Boolean).join(" ")} data-graph-node={node.id}>
    <div className="fg-tile-face" title={spec?.purpose ?? workflowTypeKey(node.type)}>
      <div className="fg-icon">{frame ? <Thumbnail digest={frame.digest} fallback={glyph}/> : glyph}</div>
      <div className="fg-tile-name">
        <small><span>{spec?.category ?? "扩展"}</span><StateIcon aria-label={resultLabel(run)} size={14} className={"fg-status " + (issue ? "danger" : tone)}/></small>
        <b>{label}</b>
      </div>
      {handles(spec?.inputs ?? [], "target")}{handles(spec?.outputs ?? [], "source")}
      <Handle className="fg-control" title="前置条件" type="target" id={CONTROL_IN} position={Position.Left} style={{ top: 58 }}/>
      <Handle className="fg-control" title="连接控制条件" type="source" id={CONTROL_OUT} position={Position.Right} style={{ top: 58 }}/>
    </div>
    <div className="fg-pins nodrag nopan">
      {([0, 1] as const).map(side => <button key={side} className={sides[side] ? "lit" : ""}
        title={"送入" + (side ? "右" : "左") + "屏 · " + (side + 1)} aria-label={label + "送入" + (side ? "右" : "左") + "屏"}
        onClick={e => { e.stopPropagation(); data.pin(node.id, side); }}><i/></button>)}
      <button title="查看此节点的执行历史" aria-label={label + "历史"} onClick={e => { e.stopPropagation(); data.history(node.id); }}>
        <History size={12}/>{attemptId ? shortId(attemptId) : "历史"}
      </button>
    </div>
    <div className={"fg-summary " + (issue ? "danger" : mark ? "attention" : tone)} title={summary}>{summary}</div>
  </div>;
});

const nodeTypes = { station: GraphTile };

export function edgeForConnection(c: Connection): WorkflowEdge | undefined {
  if (c.sourceHandle === CONTROL_OUT && c.targetHandle === CONTROL_IN) return { kind: "control", from: c.source, to: c.target, when: "succeeded" };
  if (!c.sourceHandle?.startsWith("o:") || !c.targetHandle?.startsWith("i:")) return;
  return { kind: "data", from: { node: c.source, port: c.sourceHandle.slice(2) }, to: { node: c.target, port: c.targetHandle.slice(2) } };
}

export function connectGraph(graph: WorkflowGraph, edge: WorkflowEdge) {
  if (graph.edges.length >= 512) return;
  let appended = edge;
  if (edge.kind === "data") {
    // Keep new inputs after explicitly reordered sources. Sorting is stable
    // for equal order values, including the implicit zero.
    let last = 0;
    for (const e of graph.edges) if (e.kind === "data" && e.to.node === edge.to.node && e.to.port === edge.to.port)
      last = Math.max(last, e.order ?? 0);
    if (last) appended = { ...edge, order: last };
  }
  const next = { ...graph, edges: [...graph.edges, appended] };
  try {
    const { issues } = compileWorkflowGraph(next);
    if (!issues.some(issue => issue.edge === graph.edges.length || !issue.nodeId)) return next;
  } catch { /* Graph envelope limits also apply while editing. */ }
}

interface CanvasProps {
  graph: WorkflowGraph;
  states: WorkflowNodeRunState[];
  selected?: string;
  viewers: (ViewerBinding | undefined)[];
  problems: Map<string, string>;
  marks: Map<string, string>;
  wires: Map<string, "add" | "remove">;
  readonly: boolean;
  change: (g: WorkflowGraph) => void;
  choose: (id: string) => void;
  pin: (id: string, side: Side) => void;
  history: (id: string) => void;
  openPalette: () => void;
  undo?: () => void;
  redo?: () => void;
  layout: () => void;
  fitTick: number;
}

const fitOptions = { padding: 0.12, maxZoom: 1.16 };
export function GraphCanvas(props: CanvasProps) {
  const { graph, states, selected, viewers, problems: issues, marks, change, choose, pin, history } = props;
  const { fitView, zoomIn, zoomOut } = useReactFlow();
  const width = useStore(s => s.width), height = useStore(s => s.height);
  const zoom = useStore(s => Math.round(s.transform[2] * 100));
  const ready = useNodesInitialized();
  const [drag, setDrag] = useState<{ id: string; position: XYPosition }>();
  const [edgeIndex, setEdgeIndex] = useState<number>();
  const [hint, setHint] = useState("");
  const nodeIds = graph.nodes.map(n => n.id).join("|");

  useEffect(() => {
    if (!ready || !width || !height) return;
    const frame = requestAnimationFrame(() => { void fitView(fitOptions); });
    return () => cancelAnimationFrame(frame);
  }, [width, height, nodeIds, ready, fitView, props.fitTick]);
  useEffect(() => { setEdgeIndex(undefined); }, [graph, selected]);
  useEffect(() => {
    if (!hint) return;
    const timer = setTimeout(() => setHint(""), 2800);
    return () => clearTimeout(timer);
  }, [hint]);

  const nodes: Tile[] = useMemo(() => graph.nodes.map((node, i) => {
    const layout = graph.presentation?.[node.id];
    return {
      // The cards have fixed geometry. React Flow discards cached handle bounds
      // on a new controlled node without measured dimensions, hiding its edges.
      id: node.id, type: "station", selected: selected === node.id, measured: { width: 172, height: 111 },
      position: drag?.id === node.id ? drag.position : layout ? { x: layout.x, y: layout.y } : { x: i * 225, y: 0 },
      data: {
        node, label: nodeLabel(graph, node), run: states.find(s => s.nodeId === node.id), issue: issues.get(node.id),
        mark: marks.get(node.id), sides: viewers.map(v => v?.nodeId === node.id), history, pin,
      },
    };
  }), [graph, states, selected, issues, marks, viewers, drag, history, pin]);
  const edges: Edge[] = graph.edges.map((edge, i) => {
    const source = edgeFrom(edge), target = edgeTo(edge);
    const from = graph.nodes.find(n => n.id === source);
    const control = edge.kind === "control";
    const type = from && !control ? nodeSpec(from.type)?.outputs.find(p => p.key === edge.from.port)?.type.id : undefined;
    const active = i === edgeIndex;
    const marked = marks.has(target) && marks.has(source);
    const delta = props.wires.get(workflowEdgeKey(edge));
    const color = delta === "add" ? "var(--fg-teal)" : delta === "remove" ? "var(--danger)" :
      active ? "var(--fg-hot)" : marked ? "var(--fg-plan)" : control ? "var(--subtle)" : "var(--fg-" + portTone(type) + ")";
    const label = [delta === "add" ? "＋连接" : delta === "remove" ? "−断开" : "", control ? conditionText[edge.when] : ""]
      .filter(Boolean).join(" · ");
    return {
      id: String(i), source, target, type: "default", selected: active, interactionWidth: 22,
      sourceHandle: control ? CONTROL_OUT : dataOut(edge.from.port), targetHandle: control ? CONTROL_IN : dataIn(edge.to.port),
      style: { stroke: color, strokeWidth: delta || active ? 3 : 1.75,
        strokeDasharray: delta === "remove" ? "8 5" : control ? "4 4" : undefined },
      animated: states.some(s => s.nodeId === target && s.status === "running"),
      label: label || undefined, labelStyle: { fill: delta ? color : "var(--secondary)", fontSize: 10 },
      labelBgStyle: { fill: "var(--overlay)" }, labelBgPadding: [3, 1],
    };
  });

  function connect(c: Connection) {
    const edge = edgeForConnection(c);
    const next = edge && connectGraph(graph, edge);
    if (!next) {
      setHint("不能连接。请核对端口类型、输入数量和循环依赖。");
      return;
    }
    change(next);
    choose(c.target);
  }
  function disconnect() {
    if (edgeIndex === undefined || props.readonly) return;
    change({ ...graph, edges: graph.edges.filter((_, i) => i !== edgeIndex) });
    setEdgeIndex(undefined);
  }
  return <section className={"fg-canvas" + (zoom < 54 ? " compact" : "")}
    onKeyDown={e => { if (e.key === "Delete" && edgeIndex !== undefined) disconnect(); }}>
    <header className="fg-tools">
      <strong><Network size={14}/>节点图 <small>{graph.nodes.length}</small></strong>
      <button title="撤销" disabled={!props.undo || props.readonly} onClick={props.undo}><Undo2/></button>
      <button title="重做" disabled={!props.redo || props.readonly} onClick={props.redo}><Redo2/></button>
      <button onClick={props.openPalette} title="查找节点或添加新节点 · Shift + Space"><ZoomIn/>查找 / 添加</button>
      <button onClick={props.layout} disabled={props.readonly} title="自动排列节点"><Network/>整理</button>
      {edgeIndex !== undefined && !props.readonly && <button className="danger" onClick={disconnect}>断开连接</button>}
      <div className="fg-space"/>
      <button title="缩小" onClick={() => void zoomOut()}><Minus/></button>
      <span className="fg-zoom">{zoom}%</span>
      <button title="放大" onClick={() => void zoomIn()}><Plus/></button>
      <button title="适应画布 · F" onClick={() => void fitView(fitOptions)}><Scan/></button>
    </header>
    <div className="fg-flow">
      <ReactFlow<Tile, Edge> nodes={nodes} edges={edges} nodeTypes={nodeTypes} minZoom={0.22} maxZoom={2.2}
        nodesConnectable={!props.readonly} nodesDraggable={!props.readonly} deleteKeyCode={null} multiSelectionKeyCode={null}
        fitView fitViewOptions={fitOptions} connectionLineType={ConnectionLineType.Bezier} connectionRadius={18}
        onNodeClick={(_, n) => { choose(n.id); setEdgeIndex(undefined); }} onEdgeClick={(_, e) => setEdgeIndex(Number(e.id))}
        onPaneClick={() => setEdgeIndex(undefined)} onConnect={connect}
        onNodeDrag={(_, n) => setDrag({ id: n.id, position: n.position })}
        onNodeDragStop={(_, n) => {
          setDrag(undefined);
          if (props.readonly) return;
          change({ ...graph, presentation: { ...graph.presentation, [n.id]: { ...graph.presentation?.[n.id], ...n.position } } });
        }}>
        <Background gap={24} color="var(--fg-grid)" variant={BackgroundVariant.Lines} lineWidth={0.8}/>
      </ReactFlow>
      {!nodes.length && <div className="fg-empty-canvas"><Network size={26}/><b>从一个节点开始</b>
        <button onClick={props.openPalette}><Plus size={14}/>添加节点 <kbd>Shift + Space</kbd></button></div>}
      {hint && <div className="fg-hint">{hint}</div>}
    </div>
  </section>;
}
