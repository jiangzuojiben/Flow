import type { WorkflowField, WorkflowGraph, WorkflowNodeSpec, WorkflowPort, WorkflowTypeRef } from "./types.js";
import { createOpenCvGraph, DEFAULT_SCREENSHOT_PATHS, OPENCV_NODES, parseIgnoreRegions } from "./opencv.ts";

/** Named parameter formats are resolved only from compiled-in catalog code. */
export const workflowFormats: ReadonlyMap<string, (value: string) => unknown> = new Map([
  ["flow.pixel-regions", parseIgnoreRegions],
]);

export function workflowTypeKey(type: WorkflowTypeRef) {
  return type.id + "@" + type.major;
}
export function nodeSpec(type: WorkflowTypeRef, catalog = WORKFLOW_CATALOG) {
  return catalog.find(s => s.type.id === type.id && s.type.major === type.major);
}
export function workflowDefaults(spec: WorkflowNodeSpec): Record<string, unknown> {
  return Object.fromEntries(Object.entries(spec.paramsSchema.properties).map(([key, field]) => [key, field.default]));
}

const ref = (id: string): WorkflowTypeRef => ({ id, major: 1 });
const port = (key: string, label: string, type: string): WorkflowPort => ({ key, label, type: ref(type) });
const text = port("text", "文本", "flow.text");
const items = port("items", "条目", "flow.items");
const report = port("report", "报告", "flow.report");
const image = port("image", "图片", "flow.image");

function spec(id: string, category: string, title: string, purpose: string,
  inputs: WorkflowPort[], outputs: WorkflowPort[], properties: Record<string, WorkflowField>,
  options?: Pick<WorkflowNodeSpec, "effects" | "reuse" | "produces">): WorkflowNodeSpec {
  return {
    type: ref(id), revision: "1.0.0", title, purpose, category,
    paramsSchema: { type: "object", properties, additionalProperties: false },
    inputs, outputs, effects: [], reuse: "deterministic", ...options,
  };
}

/** Serializable descriptors shared by the editor, CLI, Agent and the host-side registry. */
export const WORKFLOW_CATALOG: WorkflowNodeSpec[] = [
  spec("flow.text", "输入", "输入文本", "提供一段原始文本。内容随工作流版本保存。", [], [text], {
    text: { type: "string", title: "文本内容", default: "", multiline: true, maxLength: 32000 },
  }),
  spec("flow.workspace-image", "输入", "读取图片", "读取并归档工作区内一张 PNG、JPEG 或 WebP 图片。单张最多 6 MiB。", [], [image], {
    path: { type: "string", title: "工作区相对路径", default: "", minLength: 1, maxLength: 480 },
  }, { effects: ["workspace.read"], reuse: "snapshot" }),
  spec("flow.image-info", "统计", "图片信息", "从已归档的图片读取文件名、格式与字节数。", [image], [report], {}),
  spec("flow.lines", "处理", "提取条目", "按行拆分，去除空行和首尾空格，保留条目顺序。", [text], [items], {
    bullets: { type: "boolean", title: "去除列表前缀", default: true },
  }),
  spec("flow.check", "验收", "逐项检查", "逐项查找验收清单中的文本，列出命中和缺失，输出独立判定。", [
    { ...items, key: "actual", label: "实际条目" }, { ...items, key: "required", label: "验收清单" },
  ], [report, { ...items, key: "missing", label: "缺失条目" }], {
    ignoreCase: { type: "boolean", title: "忽略大小写", default: true },
    exact: { type: "boolean", title: "仅整行匹配", default: false },
  }, { effects: [], reuse: "deterministic", produces: "verdict" }),
  spec("flow.report", "处理", "生成报告", "把结构化检查或统计结果排成可读的文本报告。", [report], [text], {
    heading: { type: "string", title: "报告标题", default: "验收报告", maxLength: 120 },
  }),
  spec("flow.count", "统计", "字数统计", "独立统计条目数与字符数，不包含行间换行符。", [items], [report], {
    spaces: { type: "boolean", title: "计入空白字符", default: false },
  }),
  spec("flow.join", "处理", "合并文本", "按端口连入顺序，将多段文本合并成一份。", [{ ...text, many: true }], [text], {
    separator: { type: "string", title: "分隔符", default: "\n\n", maxLength: 120, multiline: true },
  }),
  spec("flow.agent", "Agent", "Agent 分析", "只读分析输入文本与工作区，将 Agent 的完整答复传给下游。", [text], [text], {
    provider: { type: "string", title: "Agent", default: "mock", enum: ["mock", "codex", "claude"], maxLength: 20 },
    prompt: { type: "string", title: "指令", default: "请归纳输入内容，标出仍需要确认的事项。", minLength: 1, maxLength: 6000, multiline: true },
  }, { effects: ["model", "workspace.read", "billable"], reuse: "explicit" }),
  spec("flow.review", "验收", "人工复核", "在待决事项中提交证据并等待人工选择。新分支须重新确认。", [text],
    [port("decision", "复核意见", "flow.decision")], {
      question: { type: "string", title: "复核问题", default: "请核对报告，是否接受这份结果？", minLength: 1, maxLength: 512, multiline: true },
    }, { effects: ["human"], reuse: "never", produces: "decision" }),
  ...OPENCV_NODES,
];

export function createReviewGraph(): WorkflowGraph {
  const nodes: WorkflowGraph["nodes"] = [];
  const edges: WorkflowGraph["edges"] = [];
  const presentation: NonNullable<WorkflowGraph["presentation"]> = {};
  function add(id: string, type: string, label: string, col: number, row: number, params: Record<string, unknown> = {}) {
    nodes.push({ id, type: ref(type), params });
    presentation[id] = { x: col * 226, y: row * 150, label };
  }
  function link(from: string, port: string, to: string, input = port) {
    edges.push({ kind: "data", from: { node: from, port }, to: { node: to, port: input } });
  }
  add("changes", "flow.text", "变更说明", 0, 0, { text: "- 支持工作流预览\n- 导出 JSON\n- 新增节点历史" });
  add("extract", "flow.lines", "提取条目", 1, 0);
  add("criteria", "flow.text", "验收清单", 0, 1, { text: "工作流预览\n导出 json\n节点历史" });
  add("requirements", "flow.lines", "拆分清单", 1, 1);
  add("check", "flow.check", "逐项检查", 2, 0.65);
  add("report", "flow.report", "生成报告", 3, 0.65);
  add("review", "flow.review", "人工复核", 4, 0.65);
  add("stats", "flow.count", "字数统计", 2, -0.35);
  link("changes", "text", "extract");
  link("criteria", "text", "requirements");
  link("extract", "items", "check", "actual");
  link("requirements", "items", "check", "required");
  link("check", "report", "report");
  link("report", "text", "review");
  link("extract", "items", "stats");
  return { schemaVersion: 2, nodes, edges, presentation };
}

/** Keep the original example for older clients. Templates are fresh, editable copies. */
export function workflowExamples() {
  const example = createReviewGraph();
  return { example, templates: [
    { id: "change-review", title: "变更验收", graph: example },
    { id: "opencv-acceptance", title: "OpenCV 自动验收 · 内置样图", graph: createOpenCvGraph() },
    { id: "opencv-workspace", title: "OpenCV 自动验收 · 工作区截图", graph: createOpenCvGraph({ paths: DEFAULT_SCREENSHOT_PATHS }) },
  ] };
}
