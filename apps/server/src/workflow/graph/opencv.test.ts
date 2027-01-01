import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseIgnoreRegions, type OpenCvMetrics } from "@flow/shared";
import { openCvExecutors, validateVisualMetrics } from "./opencv.js";
import { measureImages, probeOpenCv } from "./opencvWorker.js";

const dims = { width: 100, height: 100 };
const m: OpenCvMetrics = {
  engine: "OpenCV 4.12.0 / NumPy 2.2.0", status: "compared", tolerance: 12, ignore: [],
  baseline: dims, candidate: dims, changedPixels: 10, comparedPixels: 10000, ignoredPixels: 0, maxDelta: 13,
  deltaSum: 130, bounds: [15, 8, 10, 1],
};
const check = (maxChangedPercent: number, maxChangedPixels = 0, metrics: OpenCvMetrics = m) =>
  openCvExecutors["flow.visual-check@1"]({ signal: new AbortController().signal, inputRefs: {}, inputs: { metrics: [metrics] } },
    { maxChangedPercent, maxChangedPixels });

describe("OpenCV artifact and rule contracts", () => {
  it("uses unrounded values and accepts equality on both configured limits", async () => {
    expect(await check(0.1, 10)).toMatchObject({ verdict: "pass" });
    expect(await check(0.1, 0)).toMatchObject({ verdict: "pass" });
    expect(await check(0.09999999, 10)).toMatchObject({ verdict: "fail" });
    expect(await check(0.11, 9)).toMatchObject({ verdict: "fail" });
    expect(await check(0, 0)).toMatchObject({ verdict: "fail" });
    const mismatch: OpenCvMetrics = { engine: m.engine, baseline: dims, tolerance: 12, ignore: [],
      status: "size_mismatch", candidate: { ...dims, width: 101 } };
    expect(await check(100, 0, mismatch)).toMatchObject({ verdict: "fail" });
  });

  it("rejects inconsistent metrics and parses only integer rectangles", () => {
    expect(validateVisualMetrics(m)).toContain("0.1%");
    for (const data of [null, {}, { ...m, changedPixels: 0 }, { ...m, deltaSum: 129 }, { ...m, bounds: null },
      { ...m, engine: "" }, { ...m, comparedPixels: 0 }, { ...m, maxDelta: 12 }, { ...m, status: "size_mismatch" },
      { ...m, bounds: [0, 100, 100, 1] }, { ...m, ignore: [[0, 0, 1, 1]] }])
      expect(() => validateVisualMetrics(data)).toThrow("无效");
    expect(parseIgnoreRegions("0, 7, 10,4\r\n\n 3，5，2，8")).toEqual([[0, 7, 10, 4], [3, 5, 2, 8]]);
    for (const invalid of ["0,0,0,0", ",0,1,1", "0,1,1", "0,-1,1,1", "0,0,2.5,4", "0,0,1,1\n".repeat(33)])
      expect(() => parseIgnoreRegions(invalid)).toThrow("忽略区域");
  });

  it("aborts before starting a worker", async () => {
    const signal = AbortSignal.abort(new Error("canceled"));
    await expect(probeOpenCv(signal)).rejects.toThrow("canceled");
  });
});

// Tiny 8-bit RGBA fixtures, independent of the decoder under test.
function png(pixels: number[][]) {
  const uint = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  function chunk(type: string, data: Buffer) {
    const content = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([uint(data.length), content, uint(crc32(content))]);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([uint(pixels.length), uint(1), Buffer.from([8, 6, 0, 0, 0])])),
    chunk("IDAT", deflateSync(Buffer.from([0, ...pixels.flat()]))),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

describe.runIf(process.env.FLOW_OPENCV_TEST === "1")("isolated real OpenCV worker", () => {
  const opaque = [0, 0, 0, 255];
  const baseline = png([opaque, opaque, opaque, [200, 90, 80, 0], opaque]);
  const candidate = png([[12, 0, 0, 255], [0, 13, 0, 255], [0, 0, 14, 255], [1, 2, 3, 0], [0, 0, 0, 240]]);
  const compare = (ignore = "", image = candidate) => measureImages(new AbortController().signal, {
    baseline, candidate: image, tolerance: 12, ignore: parseIgnoreRegions(ignore),
  });
  it("uses strict per-channel tolerance, counts opacity and ignores hidden RGB", async () => {
    const { metrics } = await compare();
    expect(metrics).toMatchObject({ changedPixels: 3, comparedPixels: 5, maxDelta: 15, deltaSum: 54, bounds: [1, 0, 4, 1] });
    expect(validateVisualMetrics(metrics)).toContain("60%");
  });
  it("counts the union of ignored regions exactly once and rejects empty or out-of-range comparisons", async () => {
    const { metrics } = await compare("1,0,2,1\n2,0,3,1");
    expect(metrics).toMatchObject({ changedPixels: 0, comparedPixels: 1, ignoredPixels: 4, deltaSum: 12, maxDelta: 12, bounds: null });
    expect(validateVisualMetrics(metrics)).toContain("0%");
    await expect(compare("0,0,5,1")).rejects.toThrow("全部像素");
    await expect(compare("3,0,3,1")).rejects.toThrow("超出图像边界");
  });
  it("fails closed on undecodable image content, distinguishes a different size", async () => {
    await expect(compare("", "iVBORw0KGgo=")).rejects.toThrow("候选图无法解码");
    const animationHeader = Buffer.from("524946460e00000057454250565038580a0000000200", "hex");
    await expect(compare("", animationHeader.toString("base64"))).rejects.toThrow("不支持动图");
    const { metrics, mask, diff } = await compare("", png([opaque]));
    expect(metrics.status).toBe("size_mismatch");
    expect(metrics).not.toHaveProperty("changedPixels");
    expect(mask).toBeUndefined();
    expect(diff).toBeUndefined();
  });
});
