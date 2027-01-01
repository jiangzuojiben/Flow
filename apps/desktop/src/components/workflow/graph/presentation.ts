import { AlignLeft, Bot, ChartColumn, CheckCheck, ClipboardCheck, FileInput, FileText, GitMerge, Image, Images, Info, ListChecks, ListTree, ScanSearch, type LucideIcon } from "lucide-react";
import { nodeSpec, workflowTypeKey, type WorkflowAttempt, type WorkflowArtifactRef, type WorkflowEffect,
  type WorkflowGraphNode, type WorkflowNodeRunState, type WorkflowRunStatus } from "@flow/shared";

export const statusLabel: Record<WorkflowRunStatus | WorkflowNodeRunState["status"] | WorkflowAttempt["status"], string> = {
  completed: "已完成", pending: "待运行", ready: "就绪", running: "运行中", waiting_gate: "待复核", paused: "已暂停",
  failed: "失败", canceled: "已取消", stopped: "已停止", skipped: "已跳过", interrupted: "已中断",
};
export const effectLabel: Record<WorkflowEffect, string> = {
  model: "调用模型", "workspace.read": "读取工作区", billable: "可能计费", human: "人工确认",
};
export function resultLabel(n?: Pick<WorkflowNodeRunState | WorkflowAttempt, "verdict" | "decision" | "status">) {
  if (!n) return "未执行";
  if (n.decision) return n.decision === "accepted" ? "已接受" : "要求修改";
  if (n.verdict) return n.verdict === "pass" ? "验收通过" : "未达标";
  return statusLabel[n.status];
}
export function resultTone(n?: Pick<WorkflowNodeRunState | WorkflowAttempt, "verdict" | "decision" | "status">) {
  if (!n) return "";
  if (n.status === "failed") return "danger";
  if (n.verdict === "fail" || n.decision === "rejected" || n.status === "waiting_gate") return "warn";
  return n.status === "completed" ? "ok" : "muted";
}
export function duration(n: { startedAt?: string; completedAt?: string }) {
  if (!n.startedAt || !n.completedAt) return "—";
  const ms = Math.max(0, Date.parse(n.completedAt) - Date.parse(n.startedAt));
  return ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s";
}

export function shortId(id?: string) { return id ? "#" + id.slice(0, 5).toUpperCase() : "—"; }
export function when(date: string) {
  return new Date(date).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}
export function attemptOf(n?: WorkflowNodeRunState) { return n?.sourceAttemptId ?? n?.attemptId; }

const icons: Record<string, LucideIcon> = {
  "flow.text@1": FileInput, "flow.lines@1": ListTree, "flow.check@1": ListChecks,
  "flow.report@1": FileText, "flow.count@1": ChartColumn, "flow.join@1": GitMerge,
  "flow.agent@1": Bot, "flow.review@1": ClipboardCheck,
  "flow.workspace-image@1": Image, "flow.image-info@1": Info,
  "flow.sample-image@1": Images, "flow.opencv-measure@1": ScanSearch, "flow.visual-check@1": CheckCheck,
};
export function nodeIcon(node: WorkflowGraphNode) { return icons[workflowTypeKey(node.type)] ?? AlignLeft; }
export function portTone(type?: string) {
  return ({ "flow.items": "teal", "flow.text": "blue", "flow.report": "gold", "flow.decision": "violet",
    "flow.image": "teal", "flow.visual-metrics": "blue" } as Record<string, string>)[type ?? ""] ?? "neutral";
}
export function nodeTone(node: WorkflowGraphNode) {
  const spec = nodeSpec(node.type);
  return spec?.effects.includes("model") ? "violet" : spec?.effects.includes("human") ? "gold" : portTone(spec?.outputs[0]?.type.id);
}
export function visualRule(node: WorkflowGraphNode, spec = nodeSpec(node.type)) {
  if (!spec) return;
  const schema = spec.paramsSchema.properties;
  if (node.type.id === "flow.opencv-measure") {
    const count = String(node.params.ignoreRegions ?? "").split("\n").filter(line => line.trim()).length;
    return "通道容差 " + (node.params.tolerance ?? schema.tolerance.default) +
      (count ? " · 忽略 " + count + " 个区域" : " · 原始尺寸");
  }
  if (node.type.id === "flow.visual-check") return "占比 ≤ " + (node.params.maxChangedPercent ?? schema.maxChangedPercent.default) + "%" +
    (node.params.maxChangedPixels ? " · ≤ " + node.params.maxChangedPixels + " px" : "");
}
export function nodeSummary(node: WorkflowGraphNode) {
  const spec = nodeSpec(node.type);
  if (!spec) return "未安装 · " + workflowTypeKey(node.type);
  const rule = visualRule(node, spec);
  if (rule) return rule;
  const param = Object.values(node.params).find(v => typeof v === "string" && v.length > 0);
  return typeof param === "string" ? param.split("\n")[0] : spec.purpose;
}

export interface ViewerBinding {
  nodeId: string;
  label: string;
  ref?: WorkflowArtifactRef;
  hint?: string;
  sample?: string;
  sampleImage?: string;
}
export type Side = 0 | 1;
export type InspectorTab = "output" | "settings" | "history";
export const conditionText = { succeeded: "执行成功", passed: "验收通过", accepted: "人工接受" };
