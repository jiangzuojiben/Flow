import { randomUUID } from "node:crypto";
import {
  compileWorkflowGraph, graphImpact, graphReach, inputEdges, workflowIssueText, workflowTypeKey,
  type WorkflowBranch, type WorkflowDefinitionRecord, type WorkflowNodeRunState, type WorkflowPlanRequest,
  type WorkflowRunPlan,
} from "@flow/shared";
import type { FlowSqliteStore } from "../../db/sqliteStore.js";
import { graphDigest } from "../../db/workflowGraphStore.js";
import type { GraphRegistry } from "./registry.js";

export interface PlanInput {
  workflowId: string;
  worktreeId: string;
  expectedVersion: number;
  plan: WorkflowPlanRequest;
}

interface Review {
  fingerprint: string;
  expires: number;
  resultId?: string;
  environments?: Record<string, string>;
}

/** Planning is read-only. Only startRun may turn this plan into scheduled work. */
export class WorkflowGraphPlanner {
  private readonly reviews = new Map<string, Review>();
  constructor(private readonly store: FlowSqliteStore, private readonly registry: GraphRegistry) {}

  async preview(input: PlanInput, signal: AbortSignal): Promise<WorkflowRunPlan> {
    const { definition, executionPlan } = this.prepare(input);
    const environments: Record<string, string> = {};
    if (!input.plan.fork && !executionPlan.blocked.length) {
      const checked = new Map<string, string>();
      for (const node of definition.graph.nodes) {
        if (!executionPlan.execute.includes(node.id)) continue;
        const { spec, probe } = this.registry.resolve(node.type, definition.revisions[node.id]);
        if (!probe) continue;
        const key = workflowTypeKey(node.type);
        try {
          const environment = checked.get(key) ?? await probe(signal);
          checked.set(key, environment);
          environments[node.id] = environment;
        } catch (error) {
          signal.throwIfAborted();
          executionPlan.blocked.push(spec.title + " · " + (error instanceof Error ? error.message : "运行环境不可用。"));
          break;
        }
      }
    }
    signal.throwIfAborted();
    if (Object.keys(environments).length) executionPlan.environments = environments;
    const now = Date.now();
    for (const [key, review] of this.reviews) if (review.expires <= now) this.reviews.delete(key);
    const expires = now + 15 * 60_000;
    const digest = graphDigest(randomUUID() + executionPlan.digest);
    if (!executionPlan.blocked.length) {
      if (this.reviews.size >= 512) this.reviews.delete(this.reviews.keys().next().value!);
      this.reviews.set(digest, { fingerprint: executionPlan.digest, expires,
        environments: executionPlan.environments && { ...executionPlan.environments } });
    }
    return { ...executionPlan, digest, expiresAt: new Date(expires).toISOString() };
  }

  definition(workflowId: string, expectedVersion?: number) {
    const def = this.store.getWorkflowDef(workflowId);
    if (!def?.graph || def.kind !== "graph_v2") throw new Error("找不到对应的节点工作流。");
    if (expectedVersion !== undefined && def.version !== expectedVersion) throw new Error("节点图已更新，请重新审阅当前版本。");
    return { ...def, graph: def.graph };
  }

  private source(def: WorkflowDefinitionRecord, worktreeId: string, runId?: string) {
    if (!runId) return;
    const run = this.store.getWorkflowRun(runId);
    const frozen = this.store.getRunDefinition(runId);
    if (!run || !frozen?.graph || run.workflowId !== def.id || frozen.id !== def.id || run.projectId !== def.projectId ||
        run.worktreeId !== worktreeId) throw new Error("只能从同一工作流和工作区取回历史结果。");
    return { run, frozen: { ...frozen, graph: frozen.graph } };
  }

  prepare(input: PlanInput) {
    const { expectedVersion, workflowId, worktreeId, plan } = input;
    if (!Number.isSafeInteger(expectedVersion)) throw new Error("请提供节点图版本。");
    const def = this.definition(workflowId, expectedVersion);
    if (this.store.getWorktree(worktreeId)?.projectId !== def.projectId) throw new Error("工作区不属于当前项目。");
    const { graph, nodes, issues, revisions, order } = compileWorkflowGraph(def.graph, this.registry.catalog());
    if (issues.length) throw new Error(workflowIssueText(issues[0]));
    if (!plan?.range || !["all", "only", "through", "downstream"].includes(plan.range.scope)) throw new Error("运行范围无效。");
    const range = plan.range;
    const target = range.scope === "all" ? undefined : range.nodeId;
    if (range.scope !== "all" && (!target || !order.includes(target))) throw new Error("请选择范围内的节点。");
    if ([plan.branchId, plan.fork, plan.sourceRunId].filter(Boolean).length > 1) throw new Error("一次只能选择一份执行来源。");
    if (plan.useArchivedInputs !== undefined && (typeof plan.useArchivedInputs !== "boolean" || !plan.sourceRunId))
      throw new Error("复用归档输入需要指定来源运行。");

    const branch = plan.branchId ? this.store.graphs.branch(workflowId, plan.branchId) : undefined;
    if (plan.branchId && (!branch || branch.worktreeId !== worktreeId)) throw new Error("找不到本工作区的分支。");
    const fork = plan.fork ?? branch?.fork;
    const selected = fork ? this.store.graphs.attempt(workflowId, fork.attemptId) : undefined;
    if (fork && (!selected || !["after", "before"].includes(fork.mode))) throw new Error("请选择有效的节点执行记录。");
    if (plan.fork && range.scope !== "all") throw new Error("请先预演完整分支。");
    const sourceRunId = branch?.sourceRunId ?? selected?.runId ?? plan.sourceRunId;
    const source = this.source(def, worktreeId, sourceRunId);
    const blocked: string[] = [];
    const reuse: Record<string, string> = {};
    const reused = new Map<string, WorkflowNodeRunState>();
    const required = target ? graphReach(graph, [target], true) : new Set(order);
    const scope = range.scope === "downstream" ? graphReach(graph, [range.nodeId])
      : range.scope === "only" ? new Set([range.nodeId]) : required;
    const invalidate = target ? graphReach(graph, [target]) : new Set<string>();
    // A fork explicitly pins its upstream evidence, never Agent calls or human decisions.
    const ancestors = selected ? graphReach(graph, [selected.nodeId], true) : new Set<string>();
    if (selected) ancestors.delete(selected.nodeId);
    if (selected && fork && !branch) {
      if (!order.includes(selected.nodeId)) blocked.push("当前图已移除所选节点，请先检查原始版本。");
      const children = graphReach(graph, [selected.nodeId]);
      if (fork.mode === "after") children.delete(selected.nodeId);
      for (const id of children) invalidate.add(id);
    }
    const byId = new Map(graph.nodes.map(n => [n.id, n]));
    const specs = new Map(graph.nodes.map(n => [n.id, this.registry.resolve(n.type, revisions[n.id]).spec]));
    const parentIds = new Map(nodes.map(n => [n.id, n.dependsOn]));
    if (source) {
      const changed = new Set(graphImpact(source.frozen.graph, graph, this.registry.catalog()));
      const old = new Map(source.run.nodes.map(n => [n.nodeId, n]));
      for (const id of order) {
        const prev = old.get(id);
        const attemptId = prev?.sourceAttemptId ?? prev?.attemptId;
        const spec = specs.get(id)!;
        const explicit = fork?.mode === "after" && selected?.id === attemptId;
        const snapshot = plan.useArchivedInputs || explicit || ancestors.has(id);
        if (!prev || prev.status !== "completed" || !attemptId || changed.has(id) || invalidate.has(id) ||
            (branch && branch.reuse[id] !== attemptId) || source.frozen.revisions?.[id] !== revisions[id] ||
            spec.reuse === "never" || (spec.reuse === "explicit" && !explicit) ||
            (spec.reuse === "snapshot" && !snapshot) ||
            !parentIds.get(id)!.every(dep => reuse[dep])) continue;
        const attempt = this.store.graphs.attempt(def.id, attemptId);
        if (!attempt || attempt.nodeId !== id || attempt.status !== "completed" || attempt.revision !== revisions[id] ||
          workflowTypeKey(attempt.type) !== workflowTypeKey(byId.get(id)!.type)) continue;
        const inputs = inputEdges(graph, id).filter(e => e.kind === "data");
        if (inputs.some(e => !attempt.inputs[e.to.port]?.some(a => a.attemptId === reuse[e.from.node] && a.port === e.from.port))) continue;
        // Reject corrupt or no longer available payloads before exposing a reuse action.
        const values: Record<string, unknown> = {};
        for (const ref of attempt.outputs) {
          const saved = this.store.graphs.read(def.id, ref.id);
          if (saved.ref.digest !== ref.digest || saved.ref.attemptId !== attemptId || saved.ref.port !== ref.port)
            throw new Error("产物来源不一致，请重新执行。");
          values[ref.port] = saved.value;
        }
        this.registry.validateOutputs(spec, values);
        reuse[id] = attemptId;
        reused.set(id, {
          ...prev, attemptId: undefined, gateId: undefined, sourceAttemptId: attemptId, artifacts: attempt.outputs,
          verdict: attempt.verdict, decision: undefined, outputPreview: attempt.outputs[0]?.summary ?? "已复用",
        });
      }
    }
    if (plan.fork && selected && plan.fork.mode === "after" && reuse[selected.nodeId] !== selected.id) {
      blocked.push("所选结果已失效、未完成或不允许复用。请回到执行前，按当前规则重算。");
    }

    const execute = order.filter(id => scope.has(id) && !reuse[id]);
    if (plan.useArchivedInputs && execute.some(id => specs.get(id)?.reuse === "snapshot"))
      blocked.push("归档输入不完整、已变更或需要重跑。请取消复用并读取工作区最新文件。");
    const excluded = order.filter(id => !scope.has(id) && !reuse[id]);
    const missing = new Set<string>();
    for (const id of execute) for (const dep of parentIds.get(id)!) {
      if (!reuse[dep] && !scope.has(dep)) missing.add(dep);
    }
    if (missing.size) blocked.push("缺少兼容输入，请先运行到这里或补齐 " + [...missing].join("、"));
    const effects = [...new Set(execute.flatMap(id => specs.get(id)!.effects))];
    const result = { workflowVersion: def.version, sourceRunId, execute, reuse, excluded, effects, blocked };
    const digest = graphDigest(JSON.stringify([workflowId, worktreeId, plan.branchId, fork?.mode, fork?.attemptId,
      range.scope, target, plan.useArchivedInputs === true, revisions, graph, result]));
    const executionPlan: WorkflowRunPlan = { ...result, digest };
    const definition = { ...def, nodes, graph, revisions, executionPlan };
    const initialNodes: WorkflowNodeRunState[] = nodes.map(n => {
      const prev = reused.get(n.id);
      const meta = { nodeId: n.id, title: n.title, kind: n.kind, dependsOn: n.dependsOn };
      if (prev) return { ...prev, ...meta };
      if (excluded.includes(n.id)) return { ...meta, status: "skipped", excluded: true, outputPreview: "不在运行范围内" };
      return { ...meta, status: n.dependsOn.every(id => reuse[id]) ? "ready" : "pending" };
    });
    return { definition, initialNodes, executionPlan };
  }

  createBranch(input: PlanInput & { digest: string }): WorkflowBranch {
    const { executionPlan } = this.prepare(input);
    const review = this.verify(executionPlan, input.digest);
    if (!input.plan.fork || !executionPlan.sourceRunId) throw new Error("请选择分支起点。");
    if (review.resultId) {
      const existing = this.store.graphs.branch(input.workflowId, review.resultId);
      if (!existing) throw new Error("本预演已经提交，请重新预演。");
      return existing;
    }
    const branch: WorkflowBranch = {
      id: randomUUID(), workflowId: input.workflowId, workflowVersion: input.expectedVersion, worktreeId: input.worktreeId,
      sourceRunId: executionPlan.sourceRunId, fork: { mode: input.plan.fork.mode, attemptId: input.plan.fork.attemptId },
      reuse: executionPlan.reuse, createdAt: new Date().toISOString(),
    };
    this.store.appendEvent("workflow.branch.created", input.workflowId, { branchId: branch.id }, () => {
      this.store.graphs.addBranch(branch);
      review.resultId = branch.id;
    });
    return branch;
  }

  verify(plan: WorkflowRunPlan, digest?: string) {
    if (plan.blocked.length) throw new Error(plan.blocked.join("\n"));
    const review = digest && this.reviews.get(digest);
    if (!review || review.expires <= Date.now() || review.fingerprint !== plan.digest)
      throw new Error("执行计划已变化或过期，请重新预演并确认。");
    if (review.environments) plan.environments = { ...review.environments };
    return review;
  }
}
