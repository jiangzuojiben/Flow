import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createOpenCvGraph, ignoredPixelCount, type PixelRect } from "./opencv.ts";
import { applyWorkflowPatches, compileWorkflowGraph, graphImpact } from "./graph.ts";
import { nodeSpec, workflowExamples } from "./catalog.ts";

describe("OpenCV graph template", () => {
  it("compiles the same portable graph as the distributed template, with no Agent calls or implicit review", () => {
    const graph = createOpenCvGraph();
    const document = JSON.parse(readFileSync(new URL("../../../../docs/examples/opencv-acceptance.flowgraph", import.meta.url), "utf8"));
    const { name, description, version, ...file } = document;
    expect(name).toContain("OpenCV");
    expect(description).toBeTruthy();
    expect(version).toBe(1);
    expect(file).toEqual(graph);
    const { issues, order } = compileWorkflowGraph(graph);
    expect(issues).toEqual([]);
    expect(order).toEqual(["baseline", "candidate", "measure", "check", "report"]);
    expect(graph.nodes.flatMap(n => nodeSpec(n.type)!.effects)).toEqual([]);
  });

  it("changes only the affected operations with decimal rules, new inputs, tolerance and human review", () => {
    const paths = { baseline: "a.png", candidate: "b.png" };
    const graph = createOpenCvGraph({ paths, manualReview: true });
    expect(compileWorkflowGraph(graph).issues).toEqual([]);
    const impact = (nodeId: string, params: Record<string, unknown>) => graphImpact(graph,
      applyWorkflowPatches(graph, [{ op: "set", nodeId, params }]));
    expect(impact("check", { maxChangedPercent: 0.025 })).toEqual(["check", "report", "review"]);
    expect(impact("measure", { tolerance: 11 })).toEqual(["measure", "check", "report", "review"]);
    expect(impact("candidate", { path: "c.png" })).toEqual(["candidate", "measure", "check", "report", "review"]);
    expect(impact("measure", { ignoreRegions: "0,0,100,60" })).toEqual(["measure", "check", "report", "review"]);
  });

  it("ships a separate live template whose only effects are two workspace reads", () => {
    const document = JSON.parse(readFileSync(new URL("../../../../docs/examples/opencv-workspace.flowgraph", import.meta.url), "utf8"));
    const { nodes, edges, schemaVersion, presentation } = document;
    const graph = workflowExamples().templates.find(t => t.id === "opencv-workspace")!.graph;
    expect({ nodes, edges, schemaVersion, presentation }).toEqual(graph);
    expect(compileWorkflowGraph(graph).issues).toEqual([]);
    expect(graph.nodes.flatMap(n => nodeSpec(n.type)!.effects)).toEqual(["workspace.read", "workspace.read"]);
    expect(graph.nodes.filter(n => n.type.id === "flow.workspace-image").map(n => n.params.path))
      .toEqual(["screenshots/baseline.png", "screenshots/candidate.png"]);
  });

  it("rejects invalid numbers, even via Agent patches, while still requiring integer pixel values", () => {
    const graph = createOpenCvGraph();
    for (const [nodeId, params] of [
      ["check", { maxChangedPercent: NaN }], ["check", { maxChangedPercent: Infinity }],
      ["check", { maxChangedPercent: 100.001 }], ["check", { maxChangedPercent: -0.01 }],
      ["check", { maxChangedPercent: "1.5" }], ["check", { maxChangedPixels: 0.1 }],
      ["measure", { tolerance: 255 }], ["measure", { tolerance: 1.5 }],
      ["measure", { ignoreRegions: "0,0,0,0" }], ["measure", { ignoreRegions: "1, 3, 5" }],
      ["measure", { executable: "anything" }], ["candidate", { frame: "../other.png" }],
    ] as const) expect(() => applyWorkflowPatches(graph, [{ op: "set", nodeId, params }])).toThrow();
    for (const maxChangedPercent of [0, 0.00001, 100])
      expect(compileWorkflowGraph(createOpenCvGraph({ maxChangedPercent })).issues).toEqual([]);
  });

  it("matches discrete coverage of overlapping, nested and adjacent rectangles without double-counting", () => {
    const rects: PixelRect[] = [[2, 2, 10, 10], [4, 3, 1, 1], [6, 2, 12, 6], [1, 6, 3, 7], [1, 13, 18, 2], [13, 9, 4, 1]];
    const covered = new Set<string>();
    const selected: PixelRect[] = [];
    for (const rect of rects) {
      const [x, y, w, h] = rect;
      for (let a = x; a < x + w; a++) for (let b = y; b < y + h; b++) covered.add(a + "," + b);
      selected.push(rect);
      expect(ignoredPixelCount(selected)).toBe(covered.size);
      expect(ignoredPixelCount([...selected].reverse())).toBe(covered.size);
    }
  });
});
