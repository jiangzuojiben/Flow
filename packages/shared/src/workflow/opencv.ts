import type { WorkflowGraph, WorkflowNodeSpec, WorkflowPort, WorkflowTypeRef } from "./types.js";

const ref = (id: string): WorkflowTypeRef => ({ id, major: 1 });
const image = (key: string, label: string): WorkflowPort => ({ key, label, type: ref("flow.image") });
const metrics = { key: "metrics", label: "测量数据", type: ref("flow.visual-metrics") };
const params = { type: "object", additionalProperties: false } as const;

export const OPENCV_NODES: WorkflowNodeSpec[] = [
  {
    type: ref("flow.sample-image"), revision: "1.0.0", category: "输入", title: "内置截图",
    purpose: "读取 Flow 随附的搜索界面样图。无需项目文件，切换为同一张图可验证零差异。",
    paramsSchema: { ...params, properties: {
      frame: { type: "string", title: "示例截图", enum: ["search-before.png", "search-after.png"], default: "search-before.png", maxLength: 32 },
    } },
    inputs: [], outputs: [image("image", "截图")], effects: [], reuse: "deterministic",
  },
  {
    type: ref("flow.opencv-measure"), revision: "1.0.0", category: "视觉", title: "OpenCV 测量",
    purpose: "按原始尺寸逐像素对比基准与候选图。任一通道差值超过容差即计为变化，输出数据、差异图和掩码。",
    paramsSchema: { ...params, properties: {
      tolerance: { type: "integer", title: "单像素通道容差（0–254）", minimum: 0, maximum: 254, default: 12 },
      ignoreRegions: { type: "string", format: "flow.pixel-regions", title: "忽略区域（每行 x,y,宽,高，单位 px）", default: "", multiline: true, maxLength: 1500 },
    } },
    inputs: [image("baseline", "基准图"), image("candidate", "候选图")],
    outputs: [metrics, { ...image("diff", "差异图"), optional: true }, { ...image("mask", "像素掩码"), optional: true }],
    previewPort: "diff", effects: [], reuse: "deterministic",
  },
  {
    type: ref("flow.visual-check"), revision: "1.0.0", category: "验收", title: "视觉判定",
    purpose: "尺寸必须相同。变化占比和已启用的像素数上限均须满足，等于上限算通过。可对同一份测量重新判定。",
    paramsSchema: { ...params, properties: {
      maxChangedPercent: { type: "number", title: "变化占比上限（%）", minimum: 0, maximum: 100, default: 0.1 },
      maxChangedPixels: { type: "integer", title: "变化像素上限（0 不限）", minimum: 0, maximum: 9437184, default: 0 },
    } },
    inputs: [metrics], outputs: [{ key: "report", label: "验收结果", type: ref("flow.report") }],
    effects: [], reuse: "deterministic", produces: "verdict",
  },
];

export type PixelRect = [number, number, number, number];
export function rectWithin(rect: PixelRect, width: number, height: number) {
  return Array.isArray(rect) && rect.length === 4 && rect.every(Number.isSafeInteger) &&
    rect[0] >= 0 && rect[1] >= 0 && rect[2] > 0 && rect[3] > 0 &&
    rect[0] + rect[2] <= width && rect[1] + rect[3] <= height;
}
export function parseIgnoreRegions(value: string): PixelRect[] {
  const lines = value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (lines.length > 32) throw new Error("最多支持 32 个忽略区域。");
  return lines.map((line, index) => {
    const parts = line.split(/[,，]/).map(s => s.trim());
    const rect = parts.map(Number) as PixelRect;
    if (parts.some(part => !/^\d+$/.test(part)) || !rectWithin(rect, 8192, 8192))
      throw new Error("第 " + (index + 1) + " 个忽略区域无效。每行填写 x,y,宽,高，坐标从 0 开始，宽高须为正整数。");
    return rect;
  });
}

/** Half-open pixel rectangles. Compute the union without allocating an image. */
export function ignoredPixelCount(rects: PixelRect[]) {
  const xs = [...new Set(rects.flatMap(([x, , w]) => [x, x + w]))].sort((a, b) => a - b);
  const sorted = [...rects].sort((a, b) => a[1] - b[1]);
  let area = 0;
  for (let i = 1; i < xs.length; i++) {
    let bottom = 0;
    for (const [x, y, w, h] of sorted) {
      if (x >= xs[i] || x + w <= xs[i - 1]) continue;
      area += (xs[i] - xs[i - 1]) * Math.max(0, y + h - Math.max(bottom, y));
      bottom = Math.max(bottom, y + h);
    }
  }
  return area;
}

interface Size { width: number; height: number }
export type OpenCvMetrics = {
  engine: string;
  /** The host binds input names and digests after receiving the worker's measurement. */
  sources?: Record<"baseline" | "candidate", { name: string; digest: string }>;
  baseline: Size;
  candidate: Size;
  tolerance: number;
  ignore: PixelRect[];
} & ({ status: "size_mismatch" } | {
  status: "compared";
  comparedPixels: number;
  ignoredPixels: number;
  changedPixels: number;
  maxDelta: number;
  deltaSum: number;
  bounds: PixelRect | null;
  flatOverlay?: boolean;
});

export function pixelSize(size: Size) { return size.width + " × " + size.height; }
export function changedRatio(data: OpenCvMetrics & { status: "compared" }) {
  return data.changedPixels * 100 / data.comparedPixels;
}
export function visualPercent(value: number) {
  return value !== 0 && value < 0.0001 ? "<0.0001%" : Number(value.toFixed(4)) + "%";
}
export function measurementSummary(data: OpenCvMetrics) {
  return data.status === "size_mismatch" ? "尺寸不同 · " + pixelSize(data.baseline) + " / " + pixelSize(data.candidate)
    : "变化 " + visualPercent(changedRatio(data)) + " · " + data.changedPixels + " px";
}
export function measurementRows(data: OpenCvMetrics) {
  const rows: { label: string; value: string }[] = [];
  if (data.status === "compared") {
    rows.push(
      { label: "变化像素", value: data.changedPixels + " / " + data.comparedPixels + " px" },
      { label: "变化范围", value: data.bounds ? data.bounds.join(", ") + "（x, y, 宽, 高）" : "无" },
      { label: "最大 / 平均通道差", value: data.maxDelta + " / " + (data.deltaSum / data.comparedPixels).toFixed(3) },
      { label: "忽略像素", value: data.ignoredPixels + " px" },
    );
  }
  rows.push(
    { label: "基准 / 候选", value: pixelSize(data.baseline) + " / " + pixelSize(data.candidate) },
    { label: "通道容差", value: String(data.tolerance) },
    { label: "忽略区域", value: data.ignore.map(rect => rect.join(",")).join(" · ") || "无" },
    { label: "运行环境", value: data.engine },
  );
  if (data.sources) {
    for (const side of ["baseline", "candidate"] as const) {
      const { name, digest } = data.sources[side];
      rows.push({ label: side === "baseline" ? "基准文件" : "候选文件", value: name + " · " + digest.slice(0, 12) });
    }
  }
  return rows;
}

export interface OpenCvTemplateOptions {
  /** Omit to build a self-contained template with bundled screenshots. */
  paths?: { baseline: string; candidate: string };
  maxChangedPercent?: number;
  tolerance?: number;
  manualReview?: boolean;
}

export const DEFAULT_SCREENSHOT_PATHS = {
  baseline: "screenshots/baseline.png",
  candidate: "screenshots/candidate.png",
} as const;

export function createOpenCvGraph(options: OpenCvTemplateOptions = {}): WorkflowGraph {
  const { paths, manualReview } = options;
  const graph: WorkflowGraph = { schemaVersion: 2, nodes: [], edges: [], presentation: {} };
  function add(id: string, type: string, label: string, x: number, y: number, params: Record<string, unknown>) {
    graph.nodes.push({ id, type: ref(type), params });
    graph.presentation![id] = { x, y, label };
  }
  function wire(from: string, port: string, to: string, input = port) {
    graph.edges.push({ kind: "data", from: { node: from, port }, to: { node: to, port: input } });
  }
  for (const id of ["baseline", "candidate"] as const) {
    const baseline = id === "baseline";
    add(id, paths ? "flow.workspace-image" : "flow.sample-image", baseline ? "基准截图" : "候选截图", 0, baseline ? 0 : 154,
      paths ? { path: paths[id] } : { frame: baseline ? "search-before.png" : "search-after.png" });
    wire(id, "image", "measure", id);
  }
  add("measure", "flow.opencv-measure", "OpenCV 测量", 234, 77, { tolerance: options.tolerance ?? 12 });
  add("check", "flow.visual-check", "视觉判定", 468, 77, { maxChangedPercent: options.maxChangedPercent ?? 0.1 });
  add("report", "flow.report", "验收报告", 702, 77, { heading: "OpenCV 视觉验收" });
  wire("measure", "metrics", "check");
  wire("check", "report", "report");
  if (manualReview) {
    add("review", "flow.review", "人工复核", 936, 77, { question: "请核对基准、候选和差异图。是否接受此次变更？" });
    wire("report", "text", "review");
  }
  return graph;
}
