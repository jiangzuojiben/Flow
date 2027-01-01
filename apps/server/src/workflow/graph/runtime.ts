import { randomUUID } from "node:crypto";
import {
  inputEdges, workflowTypeKey, type DecisionGateRecord, type WorkflowAttempt, type WorkflowDefinitionRecord,
  type WorkflowGraph, type WorkflowNodeRunState, type WorkflowRunRecord,
} from "@flow/shared";
import type { AgentAdapterRegistry } from "../../adapters/cliAdapters.js";
import type { FlowSqliteStore } from "../../db/sqliteStore.js";
import type { GraphRegistry } from "./registry.js";
import { readSafeWorkspaceImage } from "../../uiReview/artifacts.js";

type PatchNode = (id: string, patch: Partial<WorkflowNodeRunState>) => void;

// An extension might take time to acknowledge cancellation. Stop waiting for
// its result immediately and release our listener on either completion path.
async function abortable<T>(signal: AbortSignal, run: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void;
  const canceled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run();
    }), canceled]);
  } finally {
    signal.removeEventListener("abort", abort!);
  }
}

export function graphSkipReason(graph: WorkflowGraph, run: WorkflowRunRecord, nodeId: string) {
  for (const edge of inputEdges(graph, nodeId)) {
    const from = edge.kind === "data" ? edge.from.node : edge.from;
    const parent = run.nodes.find(n => n.nodeId === from);
    if (parent?.status === "skipped") return "上游「" + parent.title + "」已跳过";
    if (parent?.status !== "completed" || edge.kind !== "control") continue;
    if (edge.when === "passed" && parent.verdict !== "pass") return "「" + parent.title + "」未通过验收";
    if (edge.when === "accepted" && parent.decision !== "accepted") return "「" + parent.title + "」未获人工接受";
  }
}

export class WorkflowGraphRuntime {
  constructor(private readonly store: FlowSqliteStore, private readonly adapters: AgentAdapterRegistry,
    private readonly registry: GraphRegistry) {}

  private inputs(run: WorkflowRunRecord, graph: WorkflowGraph, attempt: WorkflowAttempt) {
    const values: Record<string, unknown[]> = {};
    let total = 0, binaryBytes = 0;
    for (const edge of inputEdges(graph, attempt.nodeId)) {
      if (edge.kind !== "data") continue;
      const source = run.nodes.find(n => n.nodeId === edge.from.node);
      const ref = source?.artifacts?.find(a => a.port === edge.from.port);
      if (!ref || ref.attemptId !== (source?.sourceAttemptId ?? source?.attemptId)) throw new Error("缺少上游产物 " + edge.from.node);
      if (ref.binary) binaryBytes += ref.bytes; else total += ref.bytes;
      if (total > 1024 * 1024) throw new Error("节点输入超过 1 MiB 限制。");
      if (binaryBytes > 12 * 1024 * 1024) throw new Error("二进制节点输入超过 12 MiB 限制。");
      const artifact = this.store.graphs.read(run.workflowId, ref.id);
      if (artifact.ref.attemptId !== ref.attemptId || artifact.ref.port !== edge.from.port || artifact.ref.nodeId !== edge.from.node ||
          artifact.ref.digest !== ref.digest || workflowTypeKey(artifact.ref.type) !== workflowTypeKey(ref.type)) {
        throw new Error("上游产物与冻结输入不一致。");
      }
      this.registry.validate(ref.type, artifact.value);
      (attempt.inputs[edge.to.port] ??= []).push(ref);
      (values[edge.to.port] ??= []).push(artifact.value);
    }
    return values;
  }

  async execute(run: WorkflowRunRecord, def: WorkflowDefinitionRecord, nodeId: string, patch: PatchNode, signal: AbortSignal) {
    const node = def.graph!.nodes.find(n => n.id === nodeId)!;
    const attempt: WorkflowAttempt = {
      id: randomUUID(), workflowId: def.id, workflowVersion: def.version, projectId: def.projectId, runId: run.id,
      nodeId, type: node.type, revision: def.revisions![nodeId], startedAt: new Date().toISOString(),
      status: "running", inputs: {}, outputs: [],
    };
    this.store.runInTx(() => {
      this.store.graphs.begin(attempt);
      patch(nodeId, { status: "running", worktreeId: run.worktreeId, startedAt: attempt.startedAt, attemptId: attempt.id,
        completedAt: undefined, outputPreview: undefined, error: undefined, gateId: undefined });
    });
    try {
      signal.throwIfAborted();
      const { spec, execute } = this.registry.resolve(node.type, attempt.revision);
      const inputs = this.inputs(run, def.graph!, attempt);
      for (const port of spec.inputs) {
        const refs = attempt.inputs[port.key] ?? [];
        if ((!port.optional && !refs.length) || (!port.many && refs.length > 1) ||
          refs.some(ref => workflowTypeKey(ref.type) !== workflowTypeKey(port.type))) throw new Error("输入契约不匹配 " + port.key);
      }
      this.store.graphs.update(attempt);
      const stepSignal = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
      const result = await abortable(stepSignal, () => execute({
        inputs, inputRefs: attempt.inputs, signal: stepSignal, environment: def.executionPlan?.environments?.[nodeId],
        readImage: spec.effects.includes("workspace.read") ? async path => {
          stepSignal.throwIfAborted();
          const wt = this.store.getWorktree(run.worktreeId);
          if (!wt || wt.projectId !== run.projectId) throw new Error("运行工作区已不可用。");
          const read = await readSafeWorkspaceImage(wt.path, path);
          stepSignal.throwIfAborted();
          return read.image;
        } : undefined,
        ask: spec.effects.includes("model") ? async (provider, prompt) => {
          stepSignal.throwIfAborted();
          if (provider !== "mock" && provider !== "codex" && provider !== "claude") throw new Error("不支持这个 Agent。");
          const wt = this.store.getWorktree(run.worktreeId);
          if (!wt || wt.projectId !== run.projectId) throw new Error("运行工作区已不可用。");
          const response = await this.adapters.get(provider).runTurn({
            sessionId: "wf-" + attempt.id, providerId: provider, cwd: wt.path, policy: "plan_readonly", ephemeral: true, prompt,
          }, () => {}, stepSignal);
          if (response.exitCode !== 0) throw new Error("Agent 执行失败，退出码 " + response.exitCode);
          return response.outputText;
        } : undefined,
      }, node.params));
      stepSignal.throwIfAborted();
      if ("question" in result) {
        if (!spec.effects.includes("human") || spec.produces !== "decision") throw new Error("节点无权创建人工复核。");
        const gate: DecisionGateRecord = {
          id: randomUUID(), projectId: def.projectId, sourceType: "workflow", sourceId: run.id, status: "needs_you",
          title: run.workflowName + " · " + run.nodes.find(n => n.nodeId === nodeId)!.title,
          question: result.question, options: [{ id: "accepted", label: "接受" }, { id: "rejected", label: "要求修改" }],
          evidenceSummary: result.evidence.length > 1800 ? result.evidence.slice(0, 1800) + "\n…完整报告请查看输入版本" : result.evidence,
          createdAt: new Date().toISOString(),
        };
        this.store.runInTx(() => {
          this.store.graphs.update({ ...attempt, status: "waiting_gate" });
          this.store.insertDecisionGate(gate);
          patch(nodeId, { status: "waiting_gate", gateId: gate.id, outputPreview: "等待人工复核" });
        });
        return;
      }
      if ((spec.produces === "verdict" ? !["pass", "fail"].includes(result.verdict ?? "") : result.verdict !== undefined) ||
          spec.produces === "decision") throw new Error("节点判定与声明不符。");
      this.store.runInTx(() => {
        const state = this.complete({ ...attempt, verdict: result.verdict }, result.outputs);
        patch(nodeId, state);
      });
    } catch (err) {
      if (signal.aborted) return; // cancelRun or restart recovery seals the attempt
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
      const completedAt = new Date().toISOString();
      this.store.runInTx(() => {
        this.store.graphs.update({ ...attempt, status: "failed", completedAt, error });
        patch(nodeId, { status: "failed", completedAt, error });
      });
    }
  }

  resolve(run: WorkflowRunRecord, state: WorkflowNodeRunState, gate: DecisionGateRecord) {
    const decision = gate.resolution?.optionId;
    const attempt = state.attemptId && this.store.graphs.attempt(run.workflowId, state.attemptId);
    if (!attempt || attempt.status !== "waiting_gate" || attempt.runId !== run.id || attempt.nodeId !== state.nodeId ||
        (decision !== "accepted" && decision !== "rejected")) throw new Error("本次人工复核无效。");
    return this.complete({ ...attempt, decision }, { decision: gate.resolution });
  }

  private complete(attempt: WorkflowAttempt, values: Record<string, unknown>): Partial<WorkflowNodeRunState> {
    const { spec } = this.registry.resolve(attempt.type, attempt.revision);
    const artifacts = this.registry.validateOutputs(spec, values).map(a =>
      this.store.graphs.emit(attempt, a.port, a.type, a.value, a.summary, a.binary));
    const completedAt = new Date().toISOString();
    this.store.graphs.update({ ...attempt, outputs: artifacts, status: "completed", completedAt });
    const output = { attemptId: attempt.id, artifactIds: artifacts.map(a => a.id) };
    this.store.upsertJournalEntry(attempt.runId, attempt.nodeId, "completed", output);
    return {
      status: "completed", artifacts, output, outputPreview: artifacts[0]?.summary || "已完成",
      verdict: attempt.verdict, decision: attempt.decision, completedAt,
    };
  }
}
