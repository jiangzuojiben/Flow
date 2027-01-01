import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOpenCvGraph, createReviewGraph, nodeSpec, type WorkflowGraph, type WorkflowPlanRequest, type WorkflowRunRecord } from "@flow/shared";
import * as health from "../../adapters/cliHealth.js";
import { CodexCliAdapter } from "../../adapters/cliAdapters.js";
import { createFlowServer, type FlowServerHandle } from "../../server.js";
import { readFlowFile } from "../../projectSpace/files.js";
import { parseGraphSuggestion } from "./service.js";

let root: string;
let repo: string;
let dataDir: string;
let server: FlowServerHandle;
let run: FlowServerHandle["executeCommand"];
let projectId: string;
let worktreeId: string;
const fresh: WorkflowPlanRequest = { range: { scope: "all" } };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "flow-graph-"));
  repo = join(root, "repo");
  dataDir = join(root, "data");
  mkdirSync(repo);
  vi.spyOn(health, "detectInstalledAgentClis").mockResolvedValue([{
    providerId: "codex", displayName: "Codex", installed: true, supportsStructuredChat: true,
    supportsInteractiveCli: true, supportsSessionResume: true, defaultModel: "test",
    models: [{ id: "test", label: "Test", efforts: [] }],
  }]);
  server = await createFlowServer({ port: 0, dataDir });
  run = server.executeCommand;
  const imported = await run({ type: "project.import", repoPath: repo });
  projectId = imported.project.id;
  worktreeId = imported.mainWorktree.id;
});
afterEach(async () => {
  await server.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

async function save(graph = createReviewGraph(), id?: string, expectedVersion?: number) {
  return (await run({ type: "workflow.save", projectId, name: "Release", kind: "graph_v2", graph, id, expectedVersion })).workflow;
}
async function wait(id: string, status: WorkflowRunRecord["status"] = "completed") {
  await vi.waitFor(() => expect(server.store.getWorkflowRun(id)?.status).toBe(status), { interval: 10, timeout: 4500 });
  return server.store.getWorkflowRun(id)!;
}
async function start(workflowId: string, expectedVersion = 1, plan = fresh) {
  const input = { workflowId, worktreeId, expectedVersion, plan };
  const { plan: preview } = await run({ type: "workflow.run.plan", ...input });
  return (await run({ type: "workflow.run.start", ...input, digest: preview.digest })).run;
}
const node = (r: WorkflowRunRecord, id: string) => r.nodes.find(n => n.nodeId === id)!;
async function accept(r: WorkflowRunRecord, optionId = "accepted") {
  await run({ type: "gate.resolve", gateId: node(r, "review").gateId!, optionId });
  return wait(r.id);
}

describe("graph v2 through the Flow host", () => {
  it("round-trips the new format through the project scanner without silently overwriting edits", async () => {
    const def = await save();
    const path = relative(repo, def.filePath!).replaceAll("\\", "/");
    expect(path).toBe(".flow/workflows/release.flowgraph");
    expect(readFlowFile(repo, path)).toMatchObject({ kind: "workflow", workflow: { graph: def.graph } });
    const { preview } = await run({ type: "project.flow.scan", projectId });
    expect(preview.files[0]).toMatchObject({ executable: true, workflow: { kind: "graph_v2" } });
    const { relativePath, contentHash } = preview.files[0];
    await run({ type: "project.flow.apply", projectId, scanId: preview.scanId,
      selections: [{ relativePath, contentHash, allowExecution: true }] });
    expect(server.store.listWorkflowDefsForProject(projectId)).toHaveLength(1);
    expect(server.store.getWorkflowDef(def.id)?.version).toBe(1);
    writeFileSync(def.filePath!, "outside");
    expect((await save(createReviewGraph(), def.id, 1)).filePath).not.toBe(def.filePath);
    expect(readFileSync(def.filePath!, "utf8")).toBe("outside");
    const bad = createReviewGraph();
    bad.nodes[0].params.text = "password=private";
    expect((await save(bad)).filePath).toBeUndefined();
  });

  it("preserves full inputs, freezes a revision, distinguishes the verdict, generates reports and never carries approval", async () => {
    const graph = createReviewGraph();
    graph.nodes[0].params.text = "a".repeat(1100) + "\n支持工作流预览\n导出 JSON\n新增节点历史";
    const def = await save(graph);
    const first = await wait((await start(def.id)).id, "waiting_gate");
    expect(node(first, "check")).toMatchObject({ status: "completed", verdict: "pass" });
    expect(node(first, "changes").outputPreview!.length).toBeLessThan(1100);
    expect(node(first, "check").artifacts).toHaveLength(2);
    const artifactId = node(first, "report").artifacts![0].id;
    const oldReport = await run({ type: "workflow.artifact.read", workflowId: def.id, artifactId });
    expect(oldReport.value).toContain("已覆盖 3 / 3");
    graph.nodes.find(n => n.id === "check")!.params.ignoreCase = false;
    await save(graph, def.id, 1);
    const attemptId = node(first, "check").attemptId!;
    const frozen = await run({ type: "workflow.attempt.get", workflowId: def.id, attemptId });
    expect(frozen.node.params.ignoreCase).toBe(true);
    expect(frozen.attempt.outputs).toEqual(node(first, "check").artifacts);
    await expect(run({ type: "workflow.attempt.get", workflowId: "other", attemptId })).rejects.toThrow("冻结参数");
    const finished = await accept(first);
    expect(node(finished, "review").decision).toBe("accepted");
    const old = await run({ type: "workflow.graph.get", workflowId: def.id, runId: first.id });
    expect(old.workflow.graph!.nodes.find(n => n.id === "check")!.params.ignoreCase).toBe(true);
    const withSource = { ...fresh, sourceRunId: first.id };
    const { plan } = await run({ type: "workflow.run.plan", workflowId: def.id, worktreeId, expectedVersion: 2, plan: withSource });
    expect(plan.execute).toEqual(["check", "report", "review"]);
    expect(plan.reuse.stats).toBe(node(first, "stats").attemptId);
    const second = await wait((await start(def.id, 2, withSource)).id, "waiting_gate");
    expect(node(second, "stats").sourceAttemptId).toBe(node(first, "stats").attemptId);
    expect(node(second, "review").gateId).not.toBe(node(first, "review").gateId);
    expect(node(second, "check")).toMatchObject({ status: "completed", verdict: "fail" });
    expect(node(second, "report").outputPreview).toContain("已覆盖 2 / 3");
    const done = await accept(second, "rejected");
    expect(node(done, "review").decision).toBe("rejected");
    expect(await run({ type: "workflow.artifact.read", workflowId: def.id, artifactId })).toEqual(oldReport);
    const history = await run({ type: "workflow.history.list", workflowId: def.id, nodeId: "check", limit: 1 });
    const page2 = await run({ type: "workflow.history.list", workflowId: def.id, nodeId: "check", beforeId: history.next });
    expect(page2.attempts.map(a => a.verdict)).toEqual(["pass"]);
    expect(history.attempts[0].inputs.actual[0].attemptId).toBe(node(first, "extract").attemptId);
    expect((await run({ type: "workflow.history.list", workflowId: def.id, nodeId: "stats" })).attempts).toHaveLength(1);
  });

  it("submits patches without execution and rejects stale versions or forged operations", async () => {
    const { id } = await save();
    const args = { type: "workflow.graph.propose" as const, workflowId: id, expectedVersion: 1,
      summary: "收紧大小写", patches: [{ op: "set" as const, nodeId: "check", params: { ignoreCase: false } }] };
    const { proposal } = await run(args);
    expect(proposal.affected).toEqual(["check", "report", "review"]);
    expect((await run(args)).proposal.id).toBe(proposal.id);
    expect(server.store.getWorkflowDef(id)!.version).toBe(1);
    const decide = { type: "workflow.graph.decide" as const, workflowId: id, expectedVersion: 1, proposalId: proposal.id, decision: "apply" as const };
    expect((await run(decide)).workflow.version).toBe(2);
    await expect(run(decide)).rejects.toThrow("更新");
    await expect(run(args)).rejects.toThrow("更新");
    expect(() => parseGraphSuggestion('{"summary":"run","patches":[],"approve":true}')).toThrow();
    expect(server.store.db.prepare("SELECT * FROM workflow_runs").all()).toEqual([]);
  });
});

describe("selective execution and recovery", () => {
  it("retrieves branch source states beyond the 50 most recent runs", async () => {
    const def = await save();
    const first = await wait((await start(def.id, 1, { range: { scope: "through", nodeId: "check" } })).id);
    const isolated = await save({ schemaVersion: 2, edges: [], nodes: [{ id: "single", type: { id: "flow.text", major: 1 }, params: {} }] });
    for (let i = 0; i < 50; i++) await wait((await start(isolated.id)).id);
    expect(server.store.getSnapshot().workflowRuns.some(r => r.id === first.id)).toBe(false);
    const args = { workflowId: def.id, expectedVersion: 1, worktreeId, plan: { ...fresh, fork: {
      attemptId: node(first, "check").attemptId!, mode: "after" as const } } };
    const { plan } = await run({ type: "workflow.run.plan", ...args });
    const { branch } = await run({ type: "workflow.branch.create", ...args, digest: plan.digest });
    const record = await run({ type: "workflow.graph.get", workflowId: def.id, runId: branch.sourceRunId });
    expect(node(record.run!, "check").attemptId).toBe(branch.reuse.check);
    await expect(run({ type: "workflow.graph.get", workflowId: isolated.id, runId: branch.sourceRunId })).rejects.toThrow();
  }, 20000);

  it("makes each confirmed preview idempotent and refuses stale or altered requests", async () => {
    const def = await save();
    const args = { workflowId: def.id, worktreeId, expectedVersion: 1, plan: fresh };
    const { plan } = await run({ type: "workflow.run.plan", ...args });
    const submit = { type: "workflow.run.start" as const, ...args, digest: plan.digest };
    await expect(run({ ...submit, plan: { range: { scope: "through", nodeId: "check" } } })).rejects.toThrow("预演");
    const [a, b] = await Promise.all([run(submit), run(submit)]);
    expect(a.run.id).toBe(b.run.id);
    expect(server.store.db.prepare("SELECT id FROM workflow_runs").all()).toHaveLength(1);
    await wait(a.run.id, "waiting_gate");
    vi.spyOn(Date, "now").mockReturnValueOnce(Date.parse(plan.expiresAt!) + 1);
    await expect(run(submit)).rejects.toThrow("过期");
  });

  it("keeps the branch immutable, checks preview hashes and restores attempts without copying approval", async () => {
    const def = await save();
    const done = await accept(await wait((await start(def.id)).id, "waiting_gate"));
    const args = { workflowId: def.id, expectedVersion: 1, worktreeId, plan: { ...fresh, fork: {
      attemptId: node(done, "check").attemptId!, mode: "after" as const } } };
    const { plan } = await run({ type: "workflow.run.plan", ...args });
    expect(plan.execute).toEqual(["report", "review"]);
    await expect(run({ type: "workflow.branch.create", ...args, digest: "forged" })).rejects.toThrow("预演");
    const { branch } = await run({ type: "workflow.branch.create", ...args, digest: plan.digest });
    expect((await run({ type: "workflow.branch.create", ...args, digest: plan.digest })).branch.id).toBe(branch.id);
    expect(server.store.db.prepare("SELECT id FROM workflow_runs").all()).toHaveLength(1);
    const child = await wait((await start(def.id, 1, { ...fresh, branchId: branch.id })).id, "waiting_gate");
    expect(node(child, "check").sourceAttemptId).toBe(node(done, "check").attemptId);
    expect(node(child, "stats").sourceAttemptId).toBe(node(done, "stats").attemptId);
    expect(node(child, "review").gateId).not.toBe(node(done, "review").gateId);
    await run({ type: "workflow.run.cancel", runId: child.id });
    const history = await run({ type: "workflow.history.list", workflowId: def.id, nodeId: "review" });
    expect(history.attempts.map(a => a.status)).toEqual(["canceled", "completed"]);
    expect(server.store.getWorkflowRun(done.id)).toEqual(done);
    const before = await run({ type: "workflow.run.plan", ...args, plan: { ...fresh, fork: { ...args.plan.fork, mode: "before" } } });
    expect(before.plan.execute).toEqual(["check", "report", "review"]);
  });

  it("never expands only/downstream scopes and propagates unsatisfied conditions", async () => {
    const graph: WorkflowGraph = createReviewGraph();
    graph.nodes.find(n => n.id === "check")!.params.ignoreCase = false;
    graph.edges.push({ kind: "control", from: "check", to: "report", when: "passed" });
    const def = await save(graph);
    const info = { workflowId: def.id, expectedVersion: 1, worktreeId };
    const { plan } = await run({ type: "workflow.run.plan", ...info, plan: { range: { scope: "only", nodeId: "check" } } });
    expect(plan.blocked[0]).toContain("extract");
    const until = await wait((await start(def.id, 1, { range: { scope: "through", nodeId: "check" } })).id);
    expect(node(until, "report").excluded).toBe(true);
    const only = await wait((await start(def.id, 1, { sourceRunId: until.id, range: { scope: "only", nodeId: "check" } })).id);
    expect(node(only, "check").attemptId).not.toBe(node(until, "check").attemptId);
    expect(node(only, "stats").excluded).toBe(true);
    const rest = await wait((await start(def.id, 1, { sourceRunId: only.id, range: { scope: "downstream", nodeId: "check" } })).id);
    expect(node(rest, "report").outputPreview).toContain("未通过");
    expect(node(rest, "review").status).toBe("skipped");
    expect(node(rest, "check").verdict).toBe("fail");
    expect(server.store.db.prepare("SELECT id FROM decision_gates").all()).toHaveLength(0);
  });

  it("keeps a waiting gate after restart and binds a rejected decision to exactly one frozen run", async () => {
    const graph = createReviewGraph();
    graph.edges.push({ kind: "control", from: "review", to: "stats", when: "accepted" });
    const def = await save(graph);
    const first = await wait((await start(def.id)).id, "waiting_gate");
    await server.close();
    server = await createFlowServer({ port: 0, dataDir });
    run = server.executeCommand;
    const result = await accept(first, "rejected");
    expect(node(result, "stats").outputPreview).toContain("未获人工接受");
    await expect(run({ type: "gate.resolve", gateId: node(first, "review").gateId!, optionId: "accepted" })).rejects.toThrow();
    const { attempts } = await run({ type: "workflow.history.list", workflowId: def.id, nodeId: "review" });
    expect(attempts).toHaveLength(1);
    expect(attempts[0].decision).toBe("rejected");
  });

  it("retains failure attempts after retries, disallows unknown implementations and validates artifact ownership", async () => {
    const graph = createReviewGraph();
    graph.nodes.find(n => n.id === "criteria")!.params.text = "";
    const def = await save(graph);
    const first = await wait((await start(def.id)).id, "paused");
    expect(node(first, "check").error).toContain("为空");
    await run({ type: "workflow.run.resume", runId: first.id });
    await wait(first.id, "paused");
    const { attempts } = await run({ type: "workflow.history.list", workflowId: def.id, nodeId: "check" });
    expect(attempts.map(a => a.status)).toEqual(["failed", "failed"]);
    expect(attempts[0].id).not.toBe(attempts[1].id);
    expect(attempts[0].inputs).toEqual(attempts[1].inputs);
    graph.nodes[0].type.id = "unknown.extension";
    const unknown = await save(graph);
    expect(unknown.validationError).toContain("unknown.extension");
    await expect(start(unknown.id)).rejects.toThrow("缺少节点实现");
    await expect(run({ type: "workflow.artifact.read", workflowId: unknown.id, artifactId: node(first, "extract").artifacts![0].id }))
      .rejects.toThrow("找不到");
  });
});

describe("Agent graph collaboration", () => {
  it("uses an ephemeral, read-only model step and forwards complete output via typed edges", async () => {
    const text = "input".repeat(80) + " end-of-source";
    const answer = "A".repeat(500) + "\nend-of-answer";
    const graph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "source", type: { id: "flow.text", major: 1 }, params: { text } },
        { id: "agent", type: { id: "flow.agent", major: 1 }, params: { provider: "codex" } },
        { id: "output", type: { id: "flow.lines", major: 1 }, params: {} },
      ],
      edges: [["source", "agent"], ["agent", "output"]].map(([from, to]) =>
        ({ kind: "data", from: { node: from, port: "text" }, to: { node: to, port: "text" } })),
    };
    const def = await save(graph);
    const turn = vi.spyOn(CodexCliAdapter.prototype, "runTurn").mockResolvedValue({ outputText: answer, exitCode: 0, durationMs: 1 });
    const first = await wait((await start(def.id)).id);
    expect(turn).toHaveBeenCalledOnce();
    expect(turn.mock.calls[0][0]).toMatchObject({ policy: "plan_readonly", ephemeral: true, cwd: repo,
      prompt: expect.stringContaining(text) });
    expect(turn.mock.calls[0][0].pluginMcp).toBeUndefined();
    const result = await run({ type: "workflow.artifact.read", workflowId: def.id, artifactId: node(first, "output").artifacts![0].id });
    expect(result.value).toEqual(answer.split("\n"));
    const base = { workflowId: def.id, expectedVersion: 1, worktreeId, type: "workflow.run.plan" as const };
    const auto = await run({ ...base, plan: { ...fresh, sourceRunId: first.id } });
    expect(auto.plan.execute).toEqual(["agent", "output"]);
    expect(auto.plan.effects).toContain("model");
    const explicit = await run({ ...base, plan: { ...fresh, fork: { attemptId: node(first, "agent").attemptId!, mode: "after" } } });
    expect(explicit.plan.execute).toEqual(["output"]);
    expect(explicit.plan.effects).not.toContain("model");
    expect(turn).toHaveBeenCalledOnce();
    graph.nodes[1].params = { provider: "mock" };
    const mock = await save(graph);
    const local = await wait((await start(mock.id)).id);
    const reply = await run({ type: "workflow.artifact.read", workflowId: mock.id, artifactId: node(local, "agent").artifacts![0].id });
    expect(reply.value).toContain(text);
    expect(server.store.getSnapshot().agentSessions).toHaveLength(0);
  });

  const patches = [{ op: "set" as const, nodeId: "check", params: { ignoreCase: false } }];
  it("accepts structured read-only model output as a pending suggestion, not an edit", async () => {
    const def = await save();
    const turn = vi.spyOn(CodexCliAdapter.prototype, "runTurn").mockResolvedValue({
      outputText: JSON.stringify({ summary: "收紧规则", patches }), exitCode: 0, durationMs: 1,
    });
    const input = { type: "workflow.graph.assist" as const, workflowId: def.id, worktreeId, expectedVersion: 1,
      instruction: "区分大小写", provider: "codex" as const, nodeId: "check" };
    const result = await run(input);
    expect(result.proposal.patches).toEqual(patches);
    expect(turn.mock.calls[0][0]).toMatchObject({ policy: "plan_readonly", ephemeral: true, cwd: repo });
    expect(server.store.getWorkflowDef(def.id)?.version).toBe(1);
    turn.mockResolvedValueOnce({ outputText: "not JSON", exitCode: 0, durationMs: 1 });
    await expect(run(input)).rejects.toThrow("JSON");
    expect(server.store.graphs.proposals(def.id, 1)).toHaveLength(1);
  });

  it("does not resurrect old chat grants after the plugin switch is re-enabled", async () => {
    const def = await save();
    const { session } = await run({ type: "session.create", providerId: "codex", policy: "worktree_write", surface: "chat", worktreeId });
    const { access } = await run({ type: "workflow.graph.access", workflowId: def.id, expectedVersion: 1,
      sessionId: session.id, worktreeId, enabled: true });
    expect(access).toHaveLength(1);
    await run({ type: "plugin.system", enabled: false });
    await run({ type: "plugin.system", enabled: true });
    expect((await run({ type: "workflow.graph.get", workflowId: def.id })).access).toEqual([]);
  });

  it.each(["worktree_write", "plan_readonly"] as const)("scopes MCP discovery and proposals to a %s chat turn", async policy => {
    const def = await save();
    const { session } = await run({ type: "session.create", providerId: "codex", policy, surface: "chat", worktreeId });
    const access = { type: "workflow.graph.access" as const, workflowId: def.id, expectedVersion: 1, sessionId: session.id, worktreeId };
    await run({ ...access, enabled: true });
    let release!: () => void;
    const hold = new Promise<void>(ok => { release = ok; });
    let ticket = "";
    const turn = vi.spyOn(CodexCliAdapter.prototype, "runTurn").mockImplementation(async req => {
      ticket = req.pluginMcp?.env.FLOW_PLUGIN_TICKET ?? "";
      await hold;
      return { outputText: "done", exitCode: 0, durationMs: 1 };
    });
    const send = run({ type: "session.send", sessionId: session.id, prompt: "检查规则" });
    const request = async (name?: string, args: Record<string, unknown> = {}) => {
      const response = await fetch("http://127.0.0.1:" + server.port + "/api/plugins/agent", {
        method: "POST", headers: { "Content-Type": "application/json", authorization: "Bearer " + ticket },
        body: JSON.stringify(name ? { method: "tools/call", params: { name, arguments: args } } : { method: "tools/list" }),
      });
      return await response.json() as { ok: boolean; result: { tools: { name: string }[]; content: { text: string }[] } };
    };
    try {
      await vi.waitFor(() => expect(turn).toHaveBeenCalled());
      expect(ticket).toBeTruthy();
      const names = (await request()).result.tools.map((t: { name: string }) => t.name);
      expect(names).toContain("workflow_preview");
      expect(names.includes("workflow_propose")).toBe(policy !== "plan_readonly");
      expect((await request("workflow_graph", { workflowId: "other" })).ok).toBe(false);
      expect((await request("workflow_preview", { patches })).result.content[0].text).toContain("report");
      expect((await request("workflow_propose", { summary: "收紧", patches })).ok).toBe(policy !== "plan_readonly");
      expect((await request("workflow_run")).ok).toBe(false);
      expect(server.store.getWorkflowDef(def.id)?.version).toBe(1);
      if (policy === "plan_readonly") await run({ ...access, enabled: false });
      else await save(createReviewGraph(), def.id, 1);
      expect((await request("workflow_graph")).ok).toBe(false);
      expect((await request()).result.tools.map((t: { name: string }) => t.name)).not.toContain("workflow_graph");
    } finally {
      release();
      await send;
    }
    await vi.waitFor(async () => expect((await request()).ok).toBe(false));
  });
});

describe("host-registered extensions", () => {
  const spec = { ...nodeSpec({ id: "flow.text", major: 1 })!, title: "Test capability",
    type: { id: "test.echo", major: 1 }, revision: "1.2.3" };
  const graph = (): WorkflowGraph => ({ schemaVersion: 2, nodes: [{ id: "custom", type: spec.type, params: {} }], edges: [] });

  it("shares the host catalog across proposals, snapshots, execution, output validation and reuse", async () => {
    const execute = vi.fn(() => ({ outputs: { text: "external node" } }));
    const registry = server.workflows.registry.register(spec, execute);
    expect(() => registry.register(spec, execute)).toThrow("重复");
    expect(() => registry.resolve(spec.type, "1.2.2")).toThrow("冻结");
    expect(() => registry.validateOutputs(spec, {})).toThrow("缺少输出");
    expect(() => registry.validateOutputs(spec, { text: 123 })).toThrow("文本");
    expect(() => registry.validateOutputs(spec, { text: "ok", extra: true })).toThrow("未声明");
    expect(() => registry.register({ ...spec, type: { id: "test.write", major: 1 }, effects: ["model"] }, execute))
      .toThrow("自动复用");
    const source = graph();
    source.nodes.push({ id: "lines", type: { id: "flow.lines", major: 1 }, params: {} });
    source.edges.push({ kind: "data", from: { node: "custom", port: "text" }, to: { node: "lines", port: "text" } });
    const def = await save(source);
    const base = { workflowId: def.id, expectedVersion: 1 };
    const { proposal } = await run({ ...base, type: "workflow.graph.propose", summary: "Set text",
      patches: [{ op: "set", nodeId: "custom", params: { text: "sample" } }] });
    await run({ ...base, type: "workflow.graph.decide", proposalId: proposal.id, decision: "apply" });
    const first = await wait((await start(def.id, 2)).id);
    expect(node(first, "custom")).toMatchObject({ title: spec.title, outputPreview: "external node" });
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ ask: undefined, readImage: undefined }), { text: "sample" });
    const second = await wait((await start(def.id, 2, { range: { scope: "only", nodeId: "lines" }, sourceRunId: first.id })).id);
    expect(node(second, "custom").sourceAttemptId).toBe(node(first, "custom").attemptId);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("seals canceled attempts even when an executor ignores its signal and returns late", async () => {
    let finish!: () => void;
    const delay = new Promise<void>(resolve => { finish = resolve; });
    const execute = vi.fn(async () => { await delay; return { outputs: { text: "late" } }; });
    server.workflows.registry.register(spec, execute);
    const def = await save(graph());
    const first = await start(def.id);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    try {
      await run({ type: "workflow.run.cancel", runId: first.id });
      expect(server.store.getWorkflowRun(first.id)?.status).toBe("canceled");
    } finally { finish(); }
    await new Promise(resolve => setImmediate(resolve));
    expect(server.store.graphs.history(def.id, "custom").attempts).toMatchObject([{ status: "canceled", outputs: [] }]);
  });
});

describe("image artifacts", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=";
  const imageGraph = (path: string): WorkflowGraph => ({
    schemaVersion: 2, nodes: [
      { id: "image", type: { id: "flow.workspace-image", major: 1 }, params: { path } },
      { id: "stats", type: { id: "flow.image-info", major: 1 }, params: {} },
    ], edges: [{ kind: "data", from: { node: "image", port: "image" }, to: { node: "stats", port: "image" } }],
  });

  it("archives binary bytes once and reads the original after replacement, deletion and restart", async () => {
    const file = join(repo, "frame.png");
    writeFileSync(file, Buffer.from(png, "base64"));
    const def = await save(imageGraph("frame.png"));
    const result = await wait((await start(def.id)).id);
    const artifact = node(result, "image").artifacts![0];
    expect(artifact).toMatchObject({ binary: true, bytes: Buffer.from(png, "base64").length });
    expect(JSON.stringify(server.store.getSnapshot())).not.toContain(png);
    expect(node(result, "stats").outputPreview).toBe("frame.png");
    await wait((await start(def.id)).id);
    expect(server.store.db.prepare("SELECT digest FROM workflow_blobs").all()).toHaveLength(1);
    const read = () => run({ type: "workflow.artifact.read", workflowId: def.id, artifactId: artifact.id });
    writeFileSync(file, "not the image");
    expect((await read()).value).toMatchObject({ base64: png });
    const failed = await wait((await start(def.id, 1, { ...fresh, sourceRunId: result.id })).id, "paused");
    expect(node(failed, "image").error).toContain("不匹配");
    rmSync(file);
    await server.close();
    server = await createFlowServer({ port: 0, dataDir });
    run = server.executeCommand;
    expect((await read()).value).toEqual({ name: "frame.png", mime: "image/png", base64: png });
    server.store.db.prepare("UPDATE workflow_blobs SET bytes = ?").run(Buffer.from("corrupt"));
    await expect(read()).rejects.toThrow("校验失败");
  });

  it("does not archive files outside the active checkout", async () => {
    writeFileSync(join(root, "outside.png"), Buffer.from(png, "base64"));
    const def = await save(imageGraph("../outside.png"));
    const result = await wait((await start(def.id)).id, "paused");
    expect(node(result, "image").status).toBe("failed");
    expect(server.store.db.prepare("SELECT * FROM workflow_blobs").all()).toHaveLength(0);
  });
});

describe("OpenCV acceptance template", () => {
  const withCv = it.runIf(process.env.FLOW_OPENCV_TEST === "1");
  const paths = { baseline: "before.png", candidate: "after.png" };
  const sample = (frame: string) => readFileSync(new URL("../../../assets/ui-review/search-" + frame + ".png", import.meta.url));

  it("exposes a portable template and blocks only work requiring the missing interpreter", async () => {
    vi.stubEnv("FLOW_OPENCV_PYTHON", join(root, "absent.exe"));
    const { templates, example } = await run({ type: "workflow.catalog.list" });
    expect(example).toEqual(createReviewGraph());
    expect(templates.find(t => t.id === "opencv-acceptance")?.graph).toEqual(createOpenCvGraph());
    const def = await save(createOpenCvGraph());
    const input = { workflowId: def.id, worktreeId, expectedVersion: 1, plan: fresh };
    const { plan } = await run({ type: "workflow.run.plan", ...input });
    expect(plan.blocked[0]).toContain("FLOW_OPENCV_PYTHON");
    await expect(run({ type: "workflow.run.start", ...input, digest: plan.digest })).rejects.toThrow("重新预演");
    const partial = await wait((await start(def.id, 1, { range: { scope: "only", nodeId: "baseline" } })).id);
    expect(node(partial, "baseline").artifacts![0].binary).toBe(true);
    expect(node(partial, "measure").status).toBe("skipped");
  });

  withCv("archives the real diff, reports a business failure, then changes only the rule offline", async () => {
    const graph = createOpenCvGraph();
    const def = await save(graph);
    const first = await wait((await start(def.id)).id);
    expect(server.store.getRunDefinition(first.id)?.executionPlan?.environments?.measure).toMatch(/^OpenCV /);
    const measure = node(first, "measure");
    expect(measure.artifacts!.map(ref => ref.port)).toEqual(["metrics", "diff", "mask"]);
    const get = (index: number) => run({ type: "workflow.artifact.read", workflowId: def.id, artifactId: measure.artifacts![index].id });
    expect((await get(0)).value).toMatchObject({
      status: "compared", baseline: { width: 800, height: 560 }, changedPixels: 7170, ignoredPixels: 0,
      sources: {
        baseline: { name: "search-before.png", digest: node(first, "baseline").artifacts![0].digest },
        candidate: { name: "search-after.png", digest: node(first, "candidate").artifacts![0].digest },
      },
      comparedPixels: 448000, maxDelta: 255, deltaSum: 1010881, bounds: [214, 234, 365, 93],
    });
    for (const i of [1, 2]) expect((await get(i)).value).toMatchObject({ mime: "image/png", base64: expect.stringMatching(/^iVBOR/) });
    expect(node(first, "check")).toMatchObject({ status: "completed", verdict: "fail" });
    expect(node(first, "report").outputPreview).toContain("未达标");
    const report = await run({ type: "workflow.artifact.read", workflowId: def.id, artifactId: node(first, "report").artifacts![0].id });
    expect(report.value).toContain(node(first, "candidate").artifacts![0].digest.slice(0, 12));
    graph.nodes.find(n => n.id === "check")!.params.maxChangedPercent = 2;
    await save(graph, def.id, 1);
    vi.stubEnv("FLOW_OPENCV_PYTHON", join(root, "absent.exe"));
    const second = await wait((await start(def.id, 2, { ...fresh, sourceRunId: first.id })).id);
    expect(node(second, "measure").sourceAttemptId).toBe(measure.attemptId);
    expect(node(second, "check").verdict).toBe("pass");
    expect(node(second, "report").outputPreview).toContain("验收通过");
    expect(node(server.store.getWorkflowRun(first.id)!, "check").verdict).toBe("fail");
  });

  withCv("pauses without a verdict if Python disappears after preview and resumes against the frozen evidence", async () => {
    const def = await save(createOpenCvGraph());
    const input = { workflowId: def.id, worktreeId, expectedVersion: 1, plan: fresh };
    const { plan } = await run({ type: "workflow.run.plan", ...input });
    expect(plan.environments?.measure).toMatch(/^OpenCV /);
    vi.stubEnv("FLOW_OPENCV_PYTHON", join(root, "missing.exe"));
    const { run: started } = await run({ type: "workflow.run.start", ...input, digest: plan.digest });
    const paused = await wait(started.id, "paused");
    expect(node(paused, "measure").error).toContain("Python");
    expect(node(paused, "check").verdict).toBeUndefined();
    expect(node(paused, "report").artifacts).toBeUndefined();
    vi.unstubAllEnvs();
    await run({ type: "workflow.run.resume", runId: started.id });
    const resumed = await wait(started.id);
    expect(node(resumed, "baseline").attemptId).toBe(node(paused, "baseline").attemptId);
    expect(node(resumed, "measure").attemptId).not.toBe(node(paused, "measure").attemptId);
    expect(node(resumed, "check").verdict).toBe("fail");
  });

  withCv("rereads overwritten files by default, allows explicit archived replay and forks with exact evidence", async () => {
    writeFileSync(join(repo, paths.baseline), sample("before"));
    writeFileSync(join(repo, paths.candidate), sample("after"));
    const def = await save(createOpenCvGraph({ paths }));
    const first = await wait((await start(def.id)).id);
    expect(node(first, "check").verdict).toBe("fail");
    writeFileSync(join(repo, paths.candidate), sample("before"));
    const source = { ...fresh, sourceRunId: first.id };
    const second = await wait((await start(def.id, 1, source)).id);
    expect(node(second, "measure").outputPreview).toContain("变化 0%");
    expect(node(second, "check").verdict).toBe("pass");
    const base = { workflowId: def.id, worktreeId, expectedVersion: 1 };
    const plan = { ...source, useArchivedInputs: true, range: { scope: "downstream", nodeId: "check" } } as const;
    const { plan: preview } = await run({ type: "workflow.run.plan", ...base, plan });
    expect(preview.execute).toEqual(["check", "report"]);
    expect(preview.reuse.measure).toBe(node(first, "measure").attemptId);
    await expect(run({ type: "workflow.run.start", ...base, plan: { ...plan, useArchivedInputs: false },
      digest: preview.digest })).rejects.toThrow();
    const replay = await wait((await start(def.id, 1, plan)).id);
    expect(node(replay, "check").verdict).toBe("fail");
    const fork = { ...fresh, fork: { mode: "after", attemptId: node(first, "measure").attemptId! } } as const;
    const branchPlan = await run({ type: "workflow.run.plan", ...base, plan: fork });
    expect(branchPlan.plan.reuse).toEqual(preview.reuse);
    const { branch } = await run({ type: "workflow.branch.create", ...base, plan: fork, digest: branchPlan.plan.digest });
    const branched = await wait((await start(def.id, 1, { ...fresh, branchId: branch.id })).id);
    expect(node(branched, "check").verdict).toBe("fail");
    await save(createOpenCvGraph({ paths: { ...paths, candidate: "changed.png" } }), def.id, 1);
    const changed = await run({ type: "workflow.run.plan", ...base, expectedVersion: 2, plan: { ...source, useArchivedInputs: true } });
    expect(changed.plan.blocked.join()).toContain("归档输入不完整");
  });

  withCv("keeps manual review separate and never treats a size mismatch as zero difference", async () => {
    writeFileSync(join(repo, paths.baseline), sample("before"));
    writeFileSync(join(repo, paths.candidate), readFileSync(new URL("../../../../desktop/public/flow.png", import.meta.url)));
    const def = await save(createOpenCvGraph({ paths, maxChangedPercent: 100, manualReview: true }));
    const first = await wait((await start(def.id)).id, "waiting_gate");
    expect(node(first, "measure").artifacts!.map(ref => ref.port)).toEqual(["metrics"]);
    expect(node(first, "check").verdict).toBe("fail");
    expect(node(first, "report").outputPreview).toContain("尺寸不一致");
    const accepted = await accept(first);
    expect(node(accepted, "check").verdict).toBe("fail");
    expect(node(accepted, "review").decision).toBe("accepted");
  });
});
