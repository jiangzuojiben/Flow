import { describe, expect, it } from "vitest";
import { createReviewGraph } from "./catalog.ts";
import {
  applyWorkflowPatches, assertWorkflowGraph, compileWorkflowGraph, graphImpact, inputEdges, removeGraphNode,
} from "./graph.ts";
import type { WorkflowGraph, WorkflowPatch } from "./types.js";

describe("node graph compilation", () => {
  it("freezes defaults, deduplicates data and control dependencies and leaves the draft untouched", () => {
    const graph = createReviewGraph();
    graph.edges.push({ kind: "control", from: "check", to: "report", when: "passed" });
    const result = compileWorkflowGraph(graph);
    expect(result.issues).toEqual([]);
    expect(result.nodes.find(n => n.id === "report")!.dependsOn).toEqual(["check"]);
    expect(result.graph.nodes.find(n => n.id === "check")!.params).toMatchObject({ ignoreCase: true });
    expect(graph.nodes.find(n => n.id === "check")!.params).toEqual({});
    expect(result.order.indexOf("check")).toBeLessThan(result.order.indexOf("review"));
  });

  it("blocks incompatible ports, disallowed control sources, missing inputs and mixed cycles", () => {
    const graph = createReviewGraph();
    graph.edges.splice(0, 1);
    graph.edges.push(
      { kind: "control", from: "review", to: "check", when: "accepted" },
      { kind: "control", from: "changes", to: "extract", when: "passed" },
      { kind: "data", from: { node: "changes", port: "text" }, to: { node: "check", port: "required" } },
      { kind: "data", from: { node: "changes", port: "no" }, to: { node: "extract", port: "text" } },
      graph.edges[0],
    );
    const text = compileWorkflowGraph(graph).issues.map(i => i.message).join(" ");
    for (const problem of ["循环", "未声明验收", "类型", "请连接", "方向", "重复"]) expect(text).toContain(problem);
  });

  it("rejects host fields, duplicate IDs, invalid schema keys and wrong versions", () => {
    const graph = createReviewGraph();
    for (const value of [{ ...graph, grants: ["network"] }, { ...graph, nodes: [...graph.nodes, graph.nodes[0]] },
      { ...graph, schemaVersion: 3 }, { ...graph, presentation: JSON.parse('{"__proto__":{"x":1,"y":1}}') }]) {
      expect(() => assertWorkflowGraph(value)).toThrow();
    }
    graph.nodes[0].params.provider = "bad";
    graph.nodes[1].type.major = 10;
    expect(compileWorkflowGraph(graph).issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: "changes" }), expect.objectContaining({ nodeId: "extract" }),
    ]));
  });

  it("excludes layout from execution and invalidates only affected paths including removed edges", () => {
    const graph = createReviewGraph();
    const renamed = structuredClone(graph);
    renamed.presentation!.check = { x: 2, y: 1, label: "renamed" };
    expect(graphImpact(graph, renamed)).toEqual([]);
    const strict = applyWorkflowPatches(graph, [{ op: "set", nodeId: "check", params: { ignoreCase: false } }]);
    expect(graphImpact(graph, strict)).toEqual(["check", "report", "review"]);
    expect(graphImpact(graph, removeGraphNode(graph, "criteria"))).toEqual(["criteria", "requirements", "check", "report", "review"]);
  });

  it("applies a whole patch set or nothing, never allowing arbitrary host operations", () => {
    const graph = createReviewGraph();
    const before = JSON.stringify(graph);
    for (const patches of [
      [{ op: "run" }], [{ op: "set", nodeId: "check", params: { ignoreCase: false }, approve: true }],
      [{ op: "remove", nodeId: "changes" }], [{ op: "set", nodeId: "check", params: { ignoreCase: "false" } }],
    ]) expect(() => applyWorkflowPatches(graph, patches as WorkflowPatch[])).toThrow();
    expect(JSON.stringify(graph)).toBe(before);
  });

  it("orders multi-input edges explicitly and forbids duplicate sources", () => {
    const graph: WorkflowGraph = { schemaVersion: 2, nodes: ["a", "b", "c"].map(id => ({
      id, type: { id: id === "c" ? "flow.join" : "flow.text", major: 1 }, params: {},
    })), edges: ["a", "b"].map((node, index) => ({
      kind: "data", from: { node, port: "text" }, to: { node: "c", port: "text" }, order: 2 - index,
    })) };
    expect(compileWorkflowGraph(graph).issues).toEqual([]);
    expect(inputEdges(graph, "c")[0]).toBe(graph.edges[1]);
    graph.edges.push(graph.edges[0]);
    expect(compileWorkflowGraph(graph).issues[0].message).toContain("重复");
  });
});
