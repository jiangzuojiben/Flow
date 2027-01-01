import { ArrowRight, ArrowUp, ChevronRight, CircleAlert, Monitor, RotateCcw, Settings2, SlidersHorizontal, Trash2, Unplug } from "lucide-react";
import {
  edgeFrom, graphReach, inputEdges, nodeLabel, nodeSpec, removeGraphNode, workflowDefaults, workflowTypeKey,
  type DecisionGateRecord, type WorkflowArtifactRef, type WorkflowEdge, type WorkflowExecutionRange, type WorkflowField,
  type WorkflowGraph, type WorkflowGraphNode, type WorkflowNodeRunState, type WorkflowNodeSpec,
} from "@flow/shared";
import { ArtifactBody } from "./Viewers";
import { IgnoreRegions } from "./IgnoreRegions";
import { HistoryList, type HistoryProps } from "./History";
import { connectGraph } from "./GraphCanvas";
import { conditionText, duration, effectLabel, nodeIcon, nodeTone, resultLabel, resultTone, shortId, statusLabel,
  type InspectorTab, type Side, type ViewerBinding } from "./presentation";

interface InspectorProps {
  workflowId: string;
  graph: WorkflowGraph;
  node?: WorkflowGraphNode;
  state?: WorkflowNodeRunState;
  problem?: string;
  tab: InspectorTab;
  changeTab: (tab: InspectorTab) => void;
  readOnly: boolean;
  blockRun: boolean;
  change: (graph: WorkflowGraph) => void;
  select: (nodeId: string) => void;
  input: (ref: WorkflowArtifactRef) => void;
  choosePort: (port: string) => void;
  compareInputs: (inputs: WorkflowArtifactRef[]) => void;
  inputSource: (port: string) => ViewerBinding | undefined;
  output?: WorkflowArtifactRef;
  history: HistoryProps;
  frozenNode?: WorkflowGraphNode;
  restore: (params: Record<string, unknown>) => void;
  pin: (nodeId: string, side: Side) => void;
  plan: (range: WorkflowExecutionRange) => void;
  gate?: DecisionGateRecord;
  resolve: (gate: DecisionGateRecord, option: string) => void;
  openPalette: () => void;
}

function Field({ field, value, set }: { field: WorkflowField; value: unknown; set: (value: unknown) => void }) {
  if (field.type === "boolean") return <label className="fg-checkbox">
    <input type="checkbox" checked={value === true} onChange={e => set(e.target.checked)}/>{field.title}</label>;
  if (field.type !== "string") return <label>{field.title}<input type="number" min={field.minimum} max={field.maximum}
    step={field.type === "integer" ? 1 : "any"} value={typeof value === "number" ? value : ""}
    onChange={e => set(Number.isFinite(e.target.valueAsNumber) ? e.target.valueAsNumber : "")}/></label>;
  if (field.enum) return <label>{field.title}<select value={String(value)} onChange={e => set(e.target.value)}>
    {field.enum.map(v => <option key={v}>{v}</option>)}</select></label>;
  const props = { value: String(value), maxLength: field.maxLength, onChange: (e: { target: { value: string } }) => set(e.target.value) };
  return <label>{field.title}{field.multiline ? <textarea rows={6} {...props}/> : <input {...props}/>}</label>;
}

function Connections({ graph, node, change, spec, select }: Pick<InspectorProps, "graph" | "change" | "select"> & {
  node: WorkflowGraphNode; spec?: WorkflowNodeSpec;
}) {
  const choices = graph.nodes.filter(n => n.id !== node.id);
  const edges = graph.edges;
  const downstream = graphReach(graph, [node.id]);
  const incoming = inputEdges(graph, node.id);
  const connect = (edge: WorkflowEdge) => {
    const next = connectGraph(graph, edge);
    if (next) change(next);
  };
  function moveUp(linked: WorkflowEdge[], index: number) {
    const ordered = linked.slice();
    [ordered[index - 1], ordered[index]] = [ordered[index], ordered[index - 1]];
    const order = new Map(ordered.map((e, i) => [e, i]));
    change({ ...graph, edges: edges.map(e => e.kind === "data" && order.has(e) ? { ...e, order: order.get(e) } : e) });
  }
  const remove = (edge: WorkflowEdge) => change({ ...graph, edges: edges.filter(e => e !== edge) });
  const source = (id: string) => graph.nodes.find(n => n.id === id);
  const label = (id: string) => source(id) ? nodeLabel(graph, source(id)!) : id;

  return <>
    {spec?.inputs.map(port => {
      const linked = incoming.filter(e => e.kind === "data" && e.to.port === port.key);
      const options = choices.flatMap(n => (nodeSpec(n.type)?.outputs ?? []).filter(p => workflowTypeKey(p.type) === workflowTypeKey(port.type))
        .map(p => ({ node: n, port: p, value: n.id + ":" + p.key })));
      return <div className="fg-connection" key={port.key}>
        <small>{port.label} · {workflowTypeKey(port.type)}{port.many ? " · 多值" : ""}</small>
        {linked.map((e, i) => <div key={i} className="fg-inline">
          <button type="button" onClick={() => select(edgeFrom(e))}><ArrowRight/>{port.many && (i + 1) + ". "}{label(edgeFrom(e))} · {e.kind === "data" && e.from.port}</button>
          <span className="fg-space"/>
          {port.many && i > 0 && <button type="button" title="上移输入" onClick={() => moveUp(linked, i)}><ArrowUp/></button>}
          <button type="button" title="断开输入" onClick={() => remove(e)}><Unplug/></button>
        </div>)}
        {(!linked.length || port.many) && <select aria-label={"连接" + port.label} value="" onChange={event => {
          const [from, key] = event.target.value.split(":");
          if (!from) return;
          const edge: WorkflowEdge = { kind: "data", from: { node: from, port: key }, to: { node: node.id, port: port.key } };
          connect(edge);
        }}>
          <option value="">{options.length ? "选择输出端口…" : "暂无匹配的输出"}</option>
          {options.map(o => <option key={o.value} value={o.value}
            disabled={edges.length >= 512 || downstream.has(o.node.id) || linked.some(e =>
              e.kind === "data" && e.from.node === o.node.id && e.from.port === o.port.key)}>
            {nodeLabel(graph, o.node)} · {o.port.label}</option>)}
        </select>}
      </div>;
    })}
    <details className="fg-conditions" open={edges.some(e => e.kind === "control" && e.to === node.id) || undefined}>
      <summary>前置条件</summary>
      {edges.map((edge, i) => {
        if (edge.kind !== "control" || edge.to !== node.id) return null;
        const from = source(edge.from);
        const produces = from && nodeSpec(from.type)?.produces;
        return <div className="fg-connection" key={i}>
          <small>{label(edge.from)}</small>
          <div className="fg-inline">
            <select value={edge.when} aria-label={"条件 " + label(edge.from)} onChange={e => change({
              ...graph, edges: edges.map(old => old !== edge ? old : { ...edge, when: e.target.value as typeof edge.when }),
            })}>
              <option value="succeeded">{conditionText.succeeded}</option>
              {produces === "verdict" && <option value="passed">{conditionText.passed}</option>}
              {produces === "decision" && <option value="accepted">{conditionText.accepted}</option>}
            </select>
            <button type="button" title="移除条件" onClick={() => remove(edge)}><Unplug/></button>
          </div>
        </div>;
      })}
      <select aria-label="增加前置条件" value="" onChange={e => {
        const edge: WorkflowEdge = { kind: "control", from: e.target.value, to: node.id, when: "succeeded" };
        if (e.target.value) connect(edge);
      }}>
        <option value="">添加控制依赖…</option>
        {choices.map(n => <option key={n.id} value={n.id}
          disabled={edges.length >= 512 || downstream.has(n.id) || incoming.some(e => e.kind === "control" && e.from === n.id)}>
          {nodeLabel(graph, n)}</option>)}
      </select>
    </details>
  </>;
}

function Settings({ graph, node, readOnly, change, select, workflowId, inputSource }: InspectorProps & { node: WorkflowGraphNode }) {
  const spec = nodeSpec(node.type);
  const params = { ...spec && workflowDefaults(spec), ...node.params };
  const layout = graph.presentation?.[node.id] ?? { x: graph.nodes.indexOf(node) * 225, y: 0 };
  const patch = (key: string, value: unknown) => change({
    ...graph, nodes: graph.nodes.map(n => n !== node ? n : { ...node, params: { ...node.params, [key]: value } }),
  });
  return <fieldset disabled={readOnly} className="fg-form">
    <label>节点名称<input value={layout.label ?? ""} placeholder={spec?.title ?? node.id} maxLength={96}
      onChange={e => change({ ...graph, presentation: { ...graph.presentation, [node.id]: { ...layout, label: e.target.value } } })}/></label>
    {spec && Object.entries(spec.paramsSchema.properties).map(([key, field]) =>
      field.type === "string" && field.format === "flow.pixel-regions" ? <div className="fg-form" key={key}>
        <Field field={field} value={params[key]} set={value => patch(key, value)}/>
        <IgnoreRegions workflowId={workflowId} value={String(params[key])} source={inputSource("candidate")}
          set={value => patch(key, value)}/>
      </div> : <Field key={key} field={field} value={params[key]} set={value => patch(key, value)}/>)}
    {!spec && <pre>{JSON.stringify(node, null, 2)}</pre>}
    <h5>输入与依赖</h5>
    <Connections graph={graph} node={node} change={change} spec={spec} select={select}/>
    {spec && <small>输出 · {spec.outputs.map(o => o.label + " (" + o.key + ")").join(" / ")}</small>}
    {spec && <p>权限 · {spec.effects.map(e => effectLabel[e]).join("、") || "本地计算"}</p>}
    <button type="button" className="danger" onClick={() => change(removeGraphNode(graph, node.id))}><Trash2/>删除节点及其连线</button>
  </fieldset>;
}

function Output(props: InspectorProps & { node: WorkflowGraphNode }) {
  const { graph, node, output, state, history, gate, resolve } = props;
  const attempt = history.inspected;
  const entry = attempt ?? state;
  const refs = attempt?.outputs ?? state?.artifacts ?? [];
  const metrics = refs.find(ref => ref.type.id === "flow.visual-metrics");
  const images = Object.values(attempt?.inputs ?? {}).flat().filter(ref => ref.type.id === "flow.image");
  const spec = nodeSpec(node.type);
  const frozen = props.frozenNode;
  const original = { ...spec && workflowDefaults(spec), ...node.params };
  const changed = frozen && spec && workflowTypeKey(frozen.type) === workflowTypeKey(node.type)
    ? Object.entries(frozen.params).filter(([key, value]) => original[key] !== value) : [];
  return <div className="fg-output">
    {gate && <div className="fg-review">
      <b>等待人工复核</b><p>{gate.question}</p>
      <pre>{gate.evidenceSummary}</pre>
      <div className="fg-inline">{gate.options.map(o => <button key={o.id} onClick={() => resolve(gate, o.id)}>{o.label}</button>)}</div>
    </div>}
    {entry && <div className="fg-inline fg-result-state">
      <small>{entry.verdict || entry.decision ? statusLabel[entry.status] : "执行状态"}
        {state?.sourceAttemptId && state.sourceAttemptId === attempt?.id && " · 复用"}</small>
      <span className="fg-space"/><span className={resultTone(entry)}>{resultLabel(entry)}</span>
    </div>}
    {entry?.error && <pre className="danger">{entry.error}</pre>}
    {refs.length > 0 && output ? <>
      {metrics && <section className="fg-evidence">
        <b>{metrics.summary}</b>
        <div className="fg-inline">
          {images.length === 2 && <button onClick={() => props.compareInputs(images)}>对比原图</button>}
          {refs.map(ref => <button key={ref.id} aria-pressed={output.id === ref.id} onClick={() => props.choosePort(ref.port)}>
            {ref.port === "metrics" ? "数据" : ref.port === "diff" ? "差异图" : "掩码"}
          </button>)}
        </div>
        {output.port === "diff" && <small><span className="fg-changed">红色</span> 变化　黄色 轮廓　蓝色 忽略</small>}
        {output.port === "mask" && <small>白色 变化　黑色 未变　灰色 忽略</small>}
      </section>}
      <div className="fg-inline fg-ports">
        <select value={output.port} onChange={e => props.choosePort(e.target.value)} aria-label="输出端口">
          {refs.map(ref => <option value={ref.port} key={ref.port}>
            {spec?.outputs.find(p => p.key === ref.port)?.label || ref.port} · {shortId(ref.attemptId)}
          </option>)}
        </select>
        {([0, 1] as const).map(side => <button key={side} onClick={() => props.pin(node.id, side)}
          title={"固定当前输出到" + (side ? "右" : "左") + "屏"}><Monitor/>{side + 1}</button>)}
      </div>
      <ArtifactBody workflowId={props.workflowId} artifact={output} tools/>
    </> : !gate && <div className="fg-no-output">
      <p>{state?.outputPreview || (spec?.outputs.length ? "执行后可查看" + spec.outputs.map(o => "「" + o.label + "」").join("、") : "暂无输出")}</p>
      <button onClick={() => props.changeTab("settings")}><Settings2/>查看输入与参数<ChevronRight/></button>
    </div>}
    {attempt && <div className="fg-meta">
      {frozen && Object.keys(frozen.params).length > 0 && <>
        <details><summary>执行时参数 · {shortId(attempt.id)}</summary>
          <pre>{JSON.stringify(frozen.params, null, 2)}</pre>
        </details>
        {changed.length > 0 && <button className="fg-restore" disabled={props.blockRun}
          onClick={() => props.restore(Object.fromEntries(changed))}><RotateCcw/>审阅并恢复参数</button>}
      </>}
      <h5>本次输入</h5>
      {Object.entries(attempt.inputs).flatMap(([key, list]) => list.map(ref => {
        const parent = graph.nodes.find(n => n.id === ref.nodeId);
        return <button key={key + ref.id} onClick={() => props.input(ref)} title={ref.summary}>
          <span>{key} · {parent ? nodeLabel(graph, parent) : ref.nodeId}</span>
          <small>{shortId(ref.attemptId)}</small><ChevronRight/>
        </button>;
      }))}
      {!Object.keys(attempt.inputs).length && <small>起始节点 · 无上游输入</small>}
      <p>图 v{attempt.workflowVersion} · {attempt.revision} · {duration(attempt)}</p>
    </div>}
  </div>;
}

export function Inspector(props: InspectorProps) {
  const { node, graph, tab, changeTab, plan, blockRun, problem } = props;
  if (!node) return <aside className="fg-inspector"><header className="fg-tools"><SlidersHorizontal/>检查器</header>
    <div className="fg-placeholder">添加或选择节点以查看用途、端口与输出。<button onClick={props.openPalette}>打开节点目录</button></div></aside>;
  const spec = nodeSpec(node.type);
  const Icon = nodeIcon(node);
  const tabs = { output: "输出", settings: "输入与参数", history: "记录" } as const;
  return <aside className="fg-inspector">
    <header className="fg-tools"><strong><SlidersHorizontal/>检查器</strong><span className="fg-space"/><small>{node.id}</small></header>
    <section className={"fg-about fg-" + nodeTone(node)}>
      <div className="fg-inline"><Icon size={15}/>{spec?.title || "未安装"}<span className="fg-space"/>
        <small title={workflowTypeKey(node.type)}>{workflowTypeKey(node.type)}</small></div>
      <h3>{nodeLabel(graph, node)}</h3>
      <p>{spec?.purpose || "当前宿主缺少此节点实现。可查看定义或保留的历史结果。"}</p>
      {problem && <button className="danger" onClick={() => changeTab("settings")}><CircleAlert/>{problem}</button>}
    </section>
    <nav>{(Object.keys(tabs) as InspectorTab[]).map(key =>
      <button key={key} aria-pressed={tab === key} onClick={() => changeTab(key)}>{tabs[key]}</button>)}</nav>
    <div className="fg-inspector-scroll" key={node.id + tab}>
      {tab === "settings" ? <Settings {...props} node={node}/> : tab === "history" ?
        <HistoryList {...props.history}/> : <Output {...props} node={node}/>}
    </div>
    <footer className="fg-inline">
      <button onClick={() => plan({ scope: "only", nodeId: node.id })} disabled={blockRun}>仅此节点</button>
      <button onClick={() => plan({ scope: "through", nodeId: node.id })} disabled={blockRun}>运行到这里</button>
      <button onClick={() => plan({ scope: "downstream", nodeId: node.id })} disabled={blockRun}>更新下游</button>
    </footer>
  </aside>;
}
