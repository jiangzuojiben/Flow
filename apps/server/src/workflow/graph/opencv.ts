import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  changedRatio, ignoredPixelCount, measurementRows, measurementSummary, parseIgnoreRegions, rectWithin,
  type ChatImage, type OpenCvMetrics,
} from "@flow/shared";
import type { EnvironmentProbe, GraphExecutor } from "./registry.js";
import { isOpenCvEngine, measureImages, probeOpenCv } from "./opencvWorker.js";

export const openCvProbes: ReadonlyMap<string, EnvironmentProbe> = new Map([["flow.opencv-measure@1", probeOpenCv]]);

const maxPixels = 9 * 1024 * 1024;
const maxSide = 8192;
function integer(n: number, min: number, max: number) {
  return Number.isSafeInteger(n) && n >= min && n <= max;
}

export function validateVisualMetrics(value: unknown) {
  const m = value as OpenCvMetrics;
  const invalid = new Error("OpenCV 测量数据无效，无法判定。");
  if (m?.sources !== undefined && (!m.sources || ![m.sources.baseline, m.sources.candidate].every(s =>
    s && typeof s.name === "string" && s.name.length <= 255 && typeof s.digest === "string" && /^[0-9a-f]{64}$/.test(s.digest))))
    throw invalid;
  if (!m || !isOpenCvEngine(m.engine) || !integer(m.tolerance, 0, 254) ||
      ![m.baseline, m.candidate].every(s => s && integer(s.width, 1, maxSide) &&
        integer(s.height, 1, maxSide) && s.width * s.height <= maxPixels) ||
      !Array.isArray(m.ignore) || m.ignore.length > 32 || !m.ignore.every(r => rectWithin(r, maxSide, maxSide))) throw invalid;
  const { width, height } = m.baseline;
  if (width !== m.candidate.width || height !== m.candidate.height) {
    if (m.status !== "size_mismatch" || "changedPixels" in m || "comparedPixels" in m) throw invalid;
    return measurementSummary(m);
  }
  if (m.status !== "compared" || m.ignore.some(r => !rectWithin(r, width, height)) ||
      !integer(m.comparedPixels, 1, width * height) || m.ignoredPixels !== width * height - m.comparedPixels ||
      m.ignoredPixels !== ignoredPixelCount(m.ignore) || !integer(m.changedPixels, 0, m.comparedPixels) ||
      !integer(m.maxDelta, 0, 255) || (m.maxDelta > m.tolerance) !== Boolean(m.changedPixels) ||
      !integer(m.deltaSum, Math.max(m.maxDelta, (m.tolerance + 1) * m.changedPixels), m.maxDelta * m.comparedPixels) ||
      (m.changedPixels ? !m.bounds || !rectWithin(m.bounds, width, height) || m.bounds[2] * m.bounds[3] < m.changedPixels : m.bounds !== null) ||
      (m.flatOverlay !== undefined && typeof m.flatOverlay !== "boolean")) throw invalid;
  return measurementSummary(m);
}

function image(name: string, base64: string): ChatImage {
  return { name, base64, mime: "image/png" };
}

export const openCvExecutors: Record<string, GraphExecutor> = {
  "flow.sample-image@1": async ({ signal }, { frame }) => {
    if (frame !== "search-before.png" && frame !== "search-after.png") throw new Error("未找到指定样图。");
    const base64 = await readFile(resolve(import.meta.dirname, "../../../assets/ui-review", frame), { signal, encoding: "base64" });
    return { outputs: { image: image(frame, base64) } };
  },
  "flow.opencv-measure@1": async ({ inputs, inputRefs, signal, environment }, params) => {
    if (!environment) throw new Error("请先预演并检查 OpenCV 运行环境。");
    const ignore = parseIgnoreRegions(params.ignoreRegions as string);
    const { metrics, diff, mask } = await measureImages(signal, {
      baseline: (inputs.baseline[0] as ChatImage).base64,
      candidate: (inputs.candidate[0] as ChatImage).base64,
      tolerance: params.tolerance as number, ignore,
    });
    const source = (port: string) => ({
      name: (inputs[port][0] as ChatImage).name.replace(/[\r\n\t]/g, " "), digest: inputRefs[port][0].digest,
    });
    metrics.sources = { baseline: source("baseline"), candidate: source("candidate") };
    validateVisualMetrics(metrics);
    if (metrics.engine !== environment) throw new Error("OpenCV 环境已变更，请重新预演。");
    if (metrics.tolerance !== params.tolerance || JSON.stringify(metrics.ignore) !== JSON.stringify(ignore))
      throw new Error("OpenCV 返回的参数与预演不一致。");
    if (metrics.status === "size_mismatch") return { outputs: { metrics } };
    if (!diff || !mask) throw new Error("OpenCV 未生成完整的差异图和掩码。");
    return { outputs: { metrics, diff: image("opencv-diff.png", diff), mask: image("opencv-mask.png", mask) } };
  },
  "flow.visual-check@1": ({ inputs }, params) => {
    const m = inputs.metrics[0] as OpenCvMetrics;
    const percent = params.maxChangedPercent as number;
    const pixels = params.maxChangedPixels as number;
    const reasons: string[] = [];
    if (m.status === "size_mismatch") {
      reasons.push("原始尺寸不一致，未缩放或计算像素差异");
    } else {
      const actual = changedRatio(m);
      if (actual > percent) reasons.push("变化占比 " + actual + "% 超过 " + percent + "%");
      if (pixels > 0 && m.changedPixels > pixels) reasons.push("变化像素 " + m.changedPixels + " 超过 " + pixels);
    }
    const verdict = reasons.length ? "fail" : "pass";
    const title = (verdict === "pass" ? "验收通过" : "未达标") + " · " + measurementSummary(m);
    const rows = [
      { label: "判定依据", value: reasons.join("。") || "尺寸相同，变化未超过已启用的上限" },
      { label: "验收规则", value: "变化占比 ≤ " + percent + "%" + (pixels ? " 且变化像素 ≤ " + pixels : " · 像素数不限") },
      ...measurementRows(m),
    ];
    return { outputs: { report: { title, rows } }, verdict };
  },
};
