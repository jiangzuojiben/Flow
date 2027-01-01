import type { WorkflowNodeDef } from "../domain.js";
import { nodeSpec, workflowDefaults, workflowFormats, workflowTypeKey, WORKFLOW_CATALOG } from "./catalog.ts";
import type { WorkflowEdge, WorkflowGraph, WorkflowGraphNode, WorkflowNodeSpec, WorkflowPatch } from "./types.js";

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function record(value: unknown, keys?: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype, "节点图字段应为对象。");
  check(Object.keys(value).every(k => !Object.hasOwn(Object.prototype, k) && (!keys || keys.includes(k))), "节点图包含不支持的字段。");
}
function id(value: unknown): asserts value is string {
  check(typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(value) && !Object.hasOwn(Object.prototype, value),
    "节点、类型或端口 ID 无效。请用字母开头，最多 80 个字符。");
}
function params(value: unknown) {
  record(value);
  check(Object.keys(value).length <= 64, "节点参数过多。");
  for (const [key, v] of Object.entries(value)) {
    id(key);
    check(typeof v === "boolean" || typeof v === "string" && v.length <= 32000 ||
      typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER, "节点参数只支持文本、布尔或有限数字。");
  }
}
function validateNode(node: unknown) {
  record(node, ["id", "type", "params"]);
  id(node.id);
  record(node.type, ["id", "major"]);
  id(node.type.id);
  check(typeof node.type.major === "number" && Number.isSafeInteger(node.type.major) && node.type.major > 0, "节点类型版本无效。");
  params(node.params);
}
function validateEdge(edge: unknown) {
  record(edge);
  if (edge.kind === "data") {
    record(edge, ["kind", "from", "to", "order"]);
    for (const end of [edge.from, edge.to]) {
      record(end, ["node", "port"]);
      id(end.node);
      id(end.port);
    }
    check(edge.order === undefined || typeof edge.order === "number" && Number.isSafeInteger(edge.order) && edge.order >= 0, "连接顺序无效。");
  } else {
    record(edge, ["kind", "from", "to", "when"]);
    check(edge.kind === "control" && (edge.when === "succeeded" || edge.when === "passed" || edge.when === "accepted"), "控制条件无效。");
    id(edge.from);
    id(edge.to);
  }
}

/** Validate the portable envelope separately so incomplete or unavailable graphs remain editable. */
export function assertWorkflowGraph(value: unknown): asserts value is WorkflowGraph {
  record(value, ["schemaVersion", "nodes", "edges", "presentation"]);
  check(value.schemaVersion === 2, "不支持此节点图版本。");
  check(Array.isArray(value.nodes) && value.nodes.length <= 128 && Array.isArray(value.edges) && value.edges.length <= 512,
    "节点图仅支持最多 128 个节点和 512 条连接。");
  const ids = new Set<string>();
  for (const n of value.nodes) {
    validateNode(n);
    check(!ids.has(n.id), "节点 ID 重复 " + n.id);
    ids.add(n.id);
  }
  for (const e of value.edges) validateEdge(e);
  if (value.presentation !== undefined) {
    record(value.presentation);
    for (const [key, p] of Object.entries(value.presentation)) {
      record(p, ["x", "y", "label", "note"]);
      check(ids.has(key) && [p.x, p.y].every(v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e6), "节点布局无效。");
      check((p.label === undefined || typeof p.label === "string" && p.label.length <= 96) &&
        (p.note === undefined || typeof p.note === "string" && p.note.length <= 1024), "节点标签或说明过长。");
    }
  }
  check(JSON.stringify(value).length <= 200000, "节点图过大。");
}

export function edgeFrom(e: WorkflowEdge) { return e.kind === "data" ? e.from.node : e.from; }
export function edgeTo(e: WorkflowEdge) { return e.kind === "data" ? e.to.node : e.to; }
export function workflowEdgeKey(e: WorkflowEdge) {
  return e.kind === "data" ? [e.from.node, e.from.port, e.to.node, e.to.port].join(":") : [e.from, e.when, e.to].join(":");
}
export function nodeLabel(graph: WorkflowGraph, node: WorkflowGraphNode, catalog = WORKFLOW_CATALOG) {
  return graph.presentation?.[node.id]?.label?.trim() || nodeSpec(node.type, catalog)?.title || node.id;
}

function validateParams(spec: WorkflowNodeSpec, node: WorkflowGraphNode): string | undefined {
  const fields = spec.paramsSchema.properties;
  if (Object.keys(node.params).some(k => !Object.hasOwn(fields, k))) return "有未声明的参数。";
  for (const [key, field] of Object.entries(fields)) {
    const v = node.params[key];
    const ok = field.type === "string" ? typeof v === "string" && v.length <= field.maxLength && v.trim().length >= (field.minLength ?? 0)
      && (!field.enum || field.enum.includes(v))
      : field.type === "boolean" ? typeof v === "boolean"
      : typeof v === "number" && (field.type === "number" ? Number.isFinite(v) : Number.isSafeInteger(v)) &&
        v >= field.minimum && v <= field.maximum;
    if (!ok) return "参数「" + field.title + "」的类型、长度或取值无效。";
    if (field.type === "string" && field.format) {
      const parse = workflowFormats.get(field.format);
      if (!parse) return "缺少参数格式 " + field.format;
      try { parse(v as string); }
      catch (e) { return e instanceof Error ? e.message : "参数格式无效。"; }
    }
  }
}

export interface WorkflowGraphIssue { nodeId?: string; message: string; edge?: number }
export interface CompiledWorkflowGraph {
  graph: WorkflowGraph;
  nodes: WorkflowNodeDef[];
  issues: WorkflowGraphIssue[];
  order: string[];
  revisions: Record<string, string>;
}

/** Edges alone determine the schedule. Presentation never participates in execution. */
export function compileWorkflowGraph(source: WorkflowGraph, catalog = WORKFLOW_CATALOG): CompiledWorkflowGraph {
  assertWorkflowGraph(source);
  const issues: WorkflowGraphIssue[] = [];
  if (!source.nodes.length) issues.push({ message: "请先添加一个节点。" });
  const specs = new Map<string, WorkflowNodeSpec>();
  const deps = new Map<string, Set<string>>();
  const graph = { ...source, nodes: source.nodes.map(n => {
    deps.set(n.id, new Set());
    const spec = nodeSpec(n.type, catalog);
    if (!spec) {
      issues.push({ nodeId: n.id, message: "缺少节点实现 " + workflowTypeKey(n.type) });
      return n;
    }
    specs.set(n.id, spec);
    const resolved = { ...n, params: { ...workflowDefaults(spec), ...n.params } };
    const message = validateParams(spec, resolved);
    if (message) issues.push({ nodeId: n.id, message });
    return resolved;
  }) };
  const seen = new Set<string>();
  const wired = new Set<string>();
  graph.edges.forEach((e, edge) => {
    const from = edgeFrom(e), to = edgeTo(e);
    const error = (message: string) => issues.push({ nodeId: to, message, edge });
    if (!deps.has(from) || !deps.has(to)) return error("连接引用了不存在的节点。");
    if (from === to) return error("节点不能连接自身。");
    const key = workflowEdgeKey(e);
    if (seen.has(key)) return error("连接重复。");
    seen.add(key);
    deps.get(to)!.add(from);
    const a = specs.get(from), b = specs.get(to);
    if (!a || !b) return;
    if (e.kind === "control") {
      if (e.when === "passed" && a.produces !== "verdict") error("上游未声明验收判定。");
      if (e.when === "accepted" && a.produces !== "decision") error("上游未声明人工决定。");
      return;
    }
    const out = a.outputs.find(p => p.key === e.from.port), input = b.inputs.find(p => p.key === e.to.port);
    if (!out || !input) return error("找不到指定方向的端口。");
    if (workflowTypeKey(out.type) !== workflowTypeKey(input.type)) return error("端口类型或主版本不匹配。");
    if (e.order !== undefined && !input.many) return error("只有多值端口能指定连接顺序。");
    const slot = to + ":" + input.key;
    if (!input.many && wired.has(slot)) return error("此输入端口只接受一条连接。");
    wired.add(slot);
  });
  for (const [nodeId, spec] of specs) {
    for (const input of spec.inputs) if (!input.optional && !wired.has(nodeId + ":" + input.key)) {
      issues.push({ nodeId, message: "请连接「" + input.label + "」输入。" });
    }
  }
  const nodes: WorkflowNodeDef[] = graph.nodes.map(n => ({
    id: n.id, title: nodeLabel(graph, n, catalog), kind: "registered", dependsOn: [...deps.get(n.id)!], config: {},
  }));
  const done = new Set<string>();
  while (done.size < nodes.length) {
    const start = done.size;
    for (const n of nodes) if (n.dependsOn.every(d => done.has(d))) done.add(n.id);
    if (start === done.size) {
      issues.push({ message: "连接形成循环，请检查数据与控制连线。" });
      break;
    }
  }
  return { graph, nodes, issues, order: [...done], revisions: Object.fromEntries([...specs].map(([k, s]) => [k, s.revision])) };
}

export function graphReach(graph: WorkflowGraph, start: string[], backwards = false) {
  const set = new Set(start);
  let size = -1;
  while (set.size !== size) {
    size = set.size;
    for (const edge of graph.edges) {
      const a = edgeFrom(edge), b = edgeTo(edge);
      if (set.has(backwards ? b : a)) set.add(backwards ? a : b);
    }
  }
  return set;
}

export function inputEdges(graph: WorkflowGraph, nodeId: string) {
  return graph.edges.filter(e => edgeTo(e) === nodeId).sort((a, b) => {
    if (a.kind === "data" && b.kind === "data") {
      const compare = a.to.port === b.to.port ? 0 : a.to.port < b.to.port ? -1 : 1;
      return compare || (a.order ?? 0) - (b.order ?? 0);
    }
    if (a.kind !== b.kind) return a.kind === "data" ? -1 : 1;
    return workflowEdgeKey(a) < workflowEdgeKey(b) ? -1 : 1;
  });
}

/** Only execution semantics count. Sort object keys, keep the order of many-valued inputs. */
function signatures(graph: WorkflowGraph, catalog: WorkflowNodeSpec[]) {
  return new Map(graph.nodes.map(n => {
    const spec = nodeSpec(n.type, catalog);
    const values = { ...spec && workflowDefaults(spec), ...n.params };
    return [n.id, JSON.stringify([workflowTypeKey(n.type), Object.keys(values).sort().map(k => [k, values[k]]),
      inputEdges(graph, n.id).map(workflowEdgeKey)])];
  }));
}
export function graphImpact(before: WorkflowGraph, after: WorkflowGraph, catalog = WORKFLOW_CATALOG) {
  const a = signatures(before, catalog), b = signatures(after, catalog);
  const changed = [...new Set([...a.keys(), ...b.keys()])].filter(id => a.get(id) !== b.get(id));
  return [...new Set([...graphReach(before, changed), ...graphReach(after, changed)])];
}

export function removeGraphNode(graph: WorkflowGraph, nodeId: string): WorkflowGraph {
  const presentation = { ...graph.presentation };
  delete presentation[nodeId];
  return {
    ...graph, presentation, nodes: graph.nodes.filter(n => n.id !== nodeId),
    edges: graph.edges.filter(e => edgeTo(e) !== nodeId && edgeFrom(e) !== nodeId),
  };
}

export function layoutWorkflowGraph(graph: WorkflowGraph, catalog = WORKFLOW_CATALOG): WorkflowGraph {
  const { order, nodes } = compileWorkflowGraph(graph, catalog);
  const depths = new Map<string, number>();
  const rows = new Map<number, number>();
  const presentation = { ...graph.presentation };
  for (const key of order) {
    const depth = Math.max(0, ...nodes.find(n => n.id === key)!.dependsOn.map(d => (depths.get(d) ?? 0) + 1));
    const row = rows.get(depth) ?? 0;
    depths.set(key, depth);
    rows.set(depth, row + 1);
    presentation[key] = { ...presentation[key], x: depth * 226, y: row * 150 };
  }
  return { ...graph, presentation };
}

export function applyWorkflowPatches(source: WorkflowGraph, patches: WorkflowPatch[], catalog = WORKFLOW_CATALOG) {
  assertWorkflowGraph(source);
  check(Array.isArray(patches) && patches.length > 0 && patches.length <= 64, "一次提案须包含 1 至 64 项操作。");
  let graph = source;
  for (const patch of patches) {
    record(patch);
    if (patch.op === "add") {
      record(patch, ["op", "node"]);
      validateNode(patch.node);
      graph = { ...graph, nodes: [...graph.nodes, patch.node] };
    } else if (patch.op === "remove" || patch.op === "set") {
      record(patch, patch.op === "set" ? ["op", "nodeId", "params"] : ["op", "nodeId"]);
      id(patch.nodeId);
      check(graph.nodes.some(n => n.id === patch.nodeId), "提案引用了不存在的节点。");
      if (patch.op === "remove") graph = removeGraphNode(graph, patch.nodeId);
      else {
        params(patch.params);
        graph = { ...graph, nodes: graph.nodes.map(n => n.id === patch.nodeId ? { ...n, params: { ...n.params, ...patch.params } } : n) };
      }
    } else {
      record(patch, ["op", "edge"]);
      check(patch.op === "connect" || patch.op === "disconnect", "不支持此提案操作。");
      validateEdge(patch.edge);
      if (patch.op === "connect") graph = { ...graph, edges: [...graph.edges, patch.edge] };
      else {
        const edges = graph.edges.filter(e => workflowEdgeKey(e) !== workflowEdgeKey(patch.edge));
        check(edges.length !== graph.edges.length, "提案引用了不存在的连线。");
        graph = { ...graph, edges };
      }
    }
    assertWorkflowGraph(graph);
  }
  const { issues } = compileWorkflowGraph(graph, catalog);
  if (issues.length) throw new Error(workflowIssueText(issues[0]));
  check(graphImpact(source, graph, catalog).length > 0, "提案没有改变执行内容。");
  if (!patches.some(p => p.op === "add")) return graph;
  // Keep existing manual positions and place new nodes in free slots.
  const placement = layoutWorkflowGraph(graph, catalog).presentation!;
  const presentation = { ...graph.presentation };
  for (const node of graph.nodes) if (!presentation[node.id]) {
    const p = placement[node.id];
    while (Object.values(presentation).some(v => Math.abs(v.x - p.x) < 190 && Math.abs(v.y - p.y) < 128)) p.y += 150;
    presentation[node.id] = p;
  }
  return { ...graph, presentation };
}

export function workflowIssueText(issue: WorkflowGraphIssue) {
  return (issue.nodeId ? "[" + issue.nodeId + "] " : "") + issue.message;
}
