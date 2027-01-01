import { runCommand } from "./runCommand.js";
import { randomUUID } from "node:crypto";
import { mirrorWorkflow } from "./workflowFile.js";
import { compileWorkflowGraph, workflowIssueText, type WorkflowGraph, type WorkflowPlanRequest } from "@flow/shared";
import { WorkflowGraphPlanner } from "./graph/planner.js";
import { createGraphRegistry } from "./graph/registry.js";
import { graphSkipReason, WorkflowGraphRuntime } from "./graph/runtime.js";
import type {
  AgentProviderId,
  DecisionGateRecord,
  PermissionPolicy,
  WorkflowDefinitionRecord,
  WorkflowKind,
  WorkflowNodeDef,
  WorkflowNodeRunState,
  WorkflowRunRecord,
} from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import type { GitWorktreeManager } from "../git/worktreeManager.js";
import type { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import { runTsWorkflowPass } from "./tsWorkflowHost.js";
import {
  SuspendForGateSignal,
  validateTsWorkflowSource,
  WorkflowStopSignal,
} from "./tsWorkflowRunner.js";

const MAX_DAG_CONCURRENCY = 3;

function slugify(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "workflow"
  );
}

/** Validate DAG has no missing dependencies and no cycles (Kahn's algorithm) */
export function validateDagNodes(nodes: WorkflowNodeDef[]): string | undefined {
  if (nodes.length === 0) return "DAG must contain at least one node.";
  const ids = new Set<string>();
  for (const n of nodes) {
    if (!n.id.trim()) return "Every node must have a non-empty id.";
    if (ids.has(n.id)) return `Duplicate node id: ${n.id}`;
    ids.add(n.id);
  }
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const n of nodes) {
    for (const dep of n.dependsOn) {
      if (!ids.has(dep)) return `Node "${n.id}" depends on unknown node "${dep}".`;
      adj.get(dep)!.push(n.id);
      inDegree.set(n.id, (inDegree.get(n.id) ?? 0) + 1);
    }
  }
  const queue = nodes.filter((n) => (inDegree.get(n.id) ?? 0) === 0).map((n) => n.id);
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited += 1;
    for (const next of adj.get(cur) ?? []) {
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }
  if (visited !== nodes.length) {
    return "Cycle detected in workflow DAG edges.";
  }
  return undefined;
}

const DEFAULT_TS_WORKFLOW_TEMPLATE = `// T3 Code-compatible Durable TypeScript Workflow
// Every named primitive (agent, shell, ask, step, parallel) is checkpointed in SQLite.
// If the server pauses on ask() or restarts, replay skips completed steps automatically.
const { workflow, title, agent, shell, ask, step, stop } = Flow;

export default workflow(
  "triage-verify-ship",
  { version: 1, description: "只读审计 → 自动单测验收 → 人工决策门 → 发布总结" },
  async (input: { target?: string }) => {
    const target = input.target || "main";
    title(\`Pipeline (\${target})\`);

    const audit = await agent("audit-code", {
      title: "只读代码体检 (Agent)",
      provider: "mock",
      policy: "plan_readonly",
      prompt: \`Inspect repository files for release target \${target}. Report readiness.\`,
    });

    const verify = await shell("run-tests", {
      title: "执行自动化测试 (npm test)",
      command: "npm test",
    });

    const decision = await ask("approve-ship", {
      title: "发布决策门 · Approve Ship?",
      question: \`自动化测试结果 ok=\${verify.ok} (exit=\${verify.exitCode})。是否放行并生成发布摘要？\`,
      choices: [
        { id: "ship", label: "Ship · 确认放行", recommended: true },
        { id: "hold", label: "Hold · 暂缓发布" },
      ],
      evidence: verify.stdout.slice(-400) || audit.outputText.slice(0, 300),
    });

    if (decision.optionId !== "ship") {
      return stop(\`Held back by reviewer (\${decision.optionId})\`);
    }

    const summary = await step("publish-summary", async () => {
      return {
        shipped: true,
        target,
        verifiedOk: verify.ok,
        auditExcerpt: audit.outputText.slice(0, 120),
      };
    });

    return summary;
  }
);
`;

function createDefaultDagTemplateNodes(): WorkflowNodeDef[] {
  return [
    {
      id: "plan_readonly",
      title: "1. 只读需求分析 (Agent)",
      kind: "agent_task",
      dependsOn: [],
      worktreeStrategy: "inherit",
      position: { x: 260, y: 20 },
      config: {
        providerId: "mock",
        policy: "plan_readonly",
        prompt: "Analyze current repository structure and identify key files to update.",
      },
    },
    {
      id: "impl_worker_a",
      title: "2A. 隔离分支实现 A (Isolated Worktree)",
      kind: "agent_task",
      dependsOn: ["plan_readonly"],
      worktreeStrategy: "isolated_child",
      position: { x: 60, y: 165 },
      config: {
        providerId: "mock",
        policy: "worktree_write",
        prompt: "Implement module A changes [MOCK_EDIT:workflow-branch-a.ts]",
      },
    },
    {
      id: "impl_worker_b",
      title: "2B. 隔离分支实现 B (Isolated Worktree)",
      kind: "agent_task",
      dependsOn: ["plan_readonly"],
      worktreeStrategy: "isolated_child",
      position: { x: 460, y: 165 },
      config: {
        providerId: "mock",
        policy: "worktree_write",
        prompt: "Implement module B changes [MOCK_EDIT:workflow-branch-b.ts]",
      },
    },
    {
      id: "verify_tests",
      title: "3. 自动化单测验收 (npm test)",
      kind: "shell_verify",
      dependsOn: ["impl_worker_a", "impl_worker_b"],
      worktreeStrategy: "inherit",
      position: { x: 260, y: 315 },
      config: {
        command: "npm test",
      },
    },
    {
      id: "merge_gate",
      title: "4. 人工验收放行门 (Needs You)",
      kind: "decision_gate",
      dependsOn: ["verify_tests"],
      worktreeStrategy: "inherit",
      position: { x: 260, y: 455 },
      config: {
        question: "并行隔离实现与自动化测试已完成，请决定下一步操作：",
        choices: ["Approve & Complete", "Hold for Manual Diff Review"],
      },
    },
  ];
}

export class WorkflowEngine {
  readonly registry = createGraphRegistry();
  readonly planner: WorkflowGraphPlanner;
  private readonly graphRuntime: WorkflowGraphRuntime;
  private readonly activeRuns = new Map<string, { controller: AbortController; done: Promise<void>; wake?: boolean }>();
  private closing = false;

  constructor(
    private readonly store: FlowSqliteStore,
    private readonly worktrees: GitWorktreeManager,
    private readonly adapters: AgentAdapterRegistry
  ) {
    this.planner = new WorkflowGraphPlanner(store, this.registry);
    this.graphRuntime = new WorkflowGraphRuntime(store, adapters, this.registry);
  }

  saveWorkflow(params: {
    id?: string;
    expectedVersion?: number;
    projectId: string;
    name: string;
    description?: string;
    kind: WorkflowKind;
    graph?: WorkflowGraph;
    nodes?: WorkflowNodeDef[];
    tsSource?: string;
    sourcePlanId?: string;
  }, origin: "local" | "repository" = "local"): WorkflowDefinitionRecord {
    const project = this.store.getProject(params.projectId);
    if (!project) {
      throw new Error(`Project not found: ${params.projectId}`);
    }

    const existing = params.id ? this.store.getWorkflowDef(params.id) : undefined;
    if (params.id && (!existing || existing.projectId !== project.id || existing.kind !== params.kind))
      throw new Error("未找到对应项目的工作流。");
    if (params.expectedVersion !== undefined && params.expectedVersion !== existing?.version)
      throw new Error("工作流已在其他窗口更新。请先检查最新版本，当前草稿会保留。");
    if (!["json_dag", "ts_code", "graph_v2"].includes(params.kind)) throw new Error("不支持此工作流类型。");
    if (params.kind === "graph_v2" && (!params.graph || params.nodes || params.tsSource !== undefined ||
        !params.name.trim() || params.name.length > 120 || (existing && origin === "local" && params.expectedVersion === undefined)))
      throw new Error("请提供有效的节点图、名称与当前修订号。");
    if (params.kind !== "graph_v2" && (params.graph || params.nodes?.some(n => n.kind === "registered")))
      throw new Error("注册节点只能在新版节点图中使用。");
    let validationError: string | undefined;
    const graph = params.kind === "graph_v2" ? params.graph : undefined;
    const compiled = graph && compileWorkflowGraph(graph, this.registry.catalog());
    const nodes = compiled?.nodes ?? (params.kind === "json_dag" ? params.nodes ?? [] : []);
    const tsSource = params.kind === "ts_code" ? params.tsSource ?? DEFAULT_TS_WORKFLOW_TEMPLATE : undefined;

    // A first scan can discover a workflow already saved by this checkout.
    // Retain its local name, revision and mirror path when the definition matches.
    if (origin === "repository" && existing && (params.kind === "ts_code"
      ? existing.tsSource === tsSource
      : existing.name === params.name && existing.description === params.description &&
        (graph ? JSON.stringify(existing.graph) === JSON.stringify(graph) : JSON.stringify(existing.nodes) === JSON.stringify(nodes)))) return existing;

    if (compiled) {
      if (compiled.issues.length) validationError = workflowIssueText(compiled.issues[0]);
    } else if (params.kind === "json_dag") {
      validationError = validateDagNodes(nodes);
    } else if (origin === "local") {
      // Validation invokes the TS factory. Repository imports only store source.
      const check = validateTsWorkflowSource(tsSource ?? "");
      if (!check.ok) {
        validationError = check.error;
      }
    }

    const now = new Date().toISOString();
    const record: WorkflowDefinitionRecord = {
      id: existing?.id ?? randomUUID(),
      projectId: params.projectId,
      name: params.name.trim(),
      description: params.description?.trim() ?? existing?.description ?? "",
      kind: params.kind,
      version: existing ? existing.version + 1 : 1,
      nodes,
      graph,
      tsSource,
      sourcePlanId: params.sourcePlanId ?? existing?.sourcePlanId,
      validationError,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (origin === "local") record.filePath = mirrorWorkflow(project.repoPath, record, existing);
    this.store.upsertWorkflowDef(record);
    return record;
  }

  createFromPlan(planId: string): WorkflowDefinitionRecord {
    const plan = this.store.getPlan(planId);
    if (!plan) {
      throw new Error(`Plan not found: ${planId}`);
    }

    const activeSteps = plan.steps.filter((s) => s.decision !== "skip");
    const nodes: WorkflowNodeDef[] = [];
    let prevId: string | null = null;

    activeSteps.forEach((step, idx) => {
      const id = `step_${idx + 1}`;
      nodes.push({
        id,
        title: `${idx + 1}. ${step.title}`,
        kind: "agent_task",
        dependsOn: prevId ? [prevId] : [],
        worktreeStrategy: idx === 0 ? "isolated_child" : "inherit",
        position: { x: 240, y: 20 + idx * 135 },
        config: {
          providerId: plan.providerId,
          policy: "worktree_write",
          prompt: `Execute plan step "${step.title}": ${step.description}\nTarget files: ${step.targetFiles.join(", ") || "auto"}`,
          description: step.description,
          targetFiles: step.targetFiles,
        },
      });
      prevId = id;
    });

    const verifyCmd =
      activeSteps.find((s) => s.verificationCommand)?.verificationCommand || "npm test";
    const verifyId = "verify_suite";
    nodes.push({
      id: verifyId,
      title: `Automated Verify (${verifyCmd})`,
      kind: "shell_verify",
      dependsOn: prevId ? [prevId] : [],
      worktreeStrategy: "inherit",
      position: { x: 240, y: 20 + activeSteps.length * 135 },
      config: { command: verifyCmd },
    });

    nodes.push({
      id: "final_gate",
      title: "Final Review & Merge Gate",
      kind: "decision_gate",
      dependsOn: [verifyId],
      worktreeStrategy: "inherit",
      position: { x: 240, y: 20 + (activeSteps.length + 1) * 135 },
      config: {
        question: `Plan "${plan.title}" (v${plan.version}) finished execution and verification. Approve result?`,
        choices: ["Approve & Keep", "Request Rework"],
      },
    });

    return this.saveWorkflow({
      projectId: plan.projectId,
      name: `Plan: ${plan.title}`,
      description: `Compiled from Plan v${plan.version} (${plan.providerId})`,
      kind: "json_dag",
      nodes,
      sourcePlanId: plan.id,
    });
  }

  seedStarterTemplates(projectId: string): WorkflowDefinitionRecord[] {
    const existing = this.store.listWorkflowDefsForProject(projectId);
    if (existing.length > 0) return existing;

    const dag = this.saveWorkflow({
      projectId,
      name: "Parallel Feature Delivery (JSON DAG)",
      description: "只读规划 → 双隔离 Worktree 并行实现 → npm test 自动验证 → Needs You 放行门",
      kind: "json_dag",
      nodes: createDefaultDagTemplateNodes(),
    });

    const tsWf = this.saveWorkflow({
      projectId,
      name: "triage-verify-ship.ts (T3 Code DSL)",
      description: "手写 TypeScript 重放式工作流：agent → shell → ask (Needs You) → step 断点续跑",
      kind: "ts_code",
      tsSource: DEFAULT_TS_WORKFLOW_TEMPLATE,
    });

    return [dag, tsWf];
  }

  deleteWorkflow(workflowId: string): void {
    this.store.deleteWorkflowDef(workflowId);
  }

  async startRun(params: {
    workflowId: string;
    expectedVersion?: number;
    worktreeId: string;
    input?: Record<string, unknown>;
    plan?: WorkflowPlanRequest;
    digest?: string;
  }): Promise<WorkflowRunRecord> {
    let def = this.store.getWorkflowDef(params.workflowId);
    if (!def) {
      throw new Error(`Workflow definition not found: ${params.workflowId}`);
    }
    if (params.expectedVersion !== undefined && def.version !== params.expectedVersion)
      throw new Error("工作流已更新，请核对最新版本后再运行。");
    if (def.validationError && def.kind !== "graph_v2") {
      throw new Error(`Cannot start invalid workflow: ${def.validationError}`);
    }
    const wt = this.store.getWorktree(params.worktreeId);
    if (!wt || wt.projectId !== def.projectId) {
      throw new Error("该工作区不属于当前工作流的项目。");
    }

    const now = new Date().toISOString();
    let initialNodes: WorkflowNodeRunState[] = [];
    let review: ReturnType<WorkflowGraphPlanner["verify"]> | undefined;
    if (def.kind === "graph_v2") {
      if (!params.plan || params.plan.fork || params.expectedVersion === undefined) throw new Error("请先预演节点图，确认后再运行。");
      const prepared = this.planner.prepare({ ...params, expectedVersion: params.expectedVersion, plan: params.plan });
      review = this.planner.verify(prepared.executionPlan, params.digest);
      if (review.resultId) {
        const existing = this.store.getWorkflowRun(review.resultId);
        if (!existing) throw new Error("本预演已经提交，请重新预演。");
        return existing;
      }
      if (!prepared.executionPlan.execute.length) throw new Error("所有节点已有可复用结果，请选择重跑范围。");
      def = prepared.definition;
      initialNodes = prepared.initialNodes;
    } else {
      if (params.plan || params.digest) throw new Error("此运行范围仅适用于节点图。");
      initialNodes = def.kind === "json_dag"
        ? def.nodes.map((n) => ({
            nodeId: n.id,
            title: n.title,
            kind: n.kind,
            dependsOn: [...n.dependsOn],
            worktreeStrategy: n.worktreeStrategy,
            status: n.dependsOn.length === 0 ? "ready" : "pending",
          }))
        : [];
    }

    const run: WorkflowRunRecord = {
      id: randomUUID(),
      workflowId: def.id,
      workflowVersion: def.version,
      workflowName: def.name,
      workflowKind: def.kind,
      projectId: def.projectId,
      worktreeId: wt.id,
      title: `${def.name} · ${wt.branch}`,
      status: "running",
      input: params.input ?? {},
      nodes: initialNodes,
      createdAt: now,
      updatedAt: now,
    };

    this.store.runInTx(() => {
      this.store.insertWorkflowRun(run, def);
      if (review) review.resultId = run.id;
    });
    this.driveRun(run.id);
    return this.store.getWorkflowRun(run.id) ?? run;
  }

  async resumeRun(runId: string): Promise<WorkflowRunRecord> {
    const run = this.store.getWorkflowRun(runId);
    if (!run) {
      throw new Error(`Workflow run not found: ${runId}`);
    }
    if (run.status !== "paused" || this.activeRuns.get(runId)?.controller.signal.aborted) {
      return run;
    }

    // Reset failed nodes back to ready so only unfinished steps re-run (completed steps stay journaled!)
    const resetNodes = run.nodes.map((n) =>
      n.status === "failed" ? { ...n, status: "ready" as const, error: undefined } : n
    );
    const updated = this.store.updateWorkflowRun(
      runId,
      { status: "running", error: undefined, nodes: resetNodes },
      "workflow.run.resumed"
    );

    this.driveRun(runId);
    return updated;
  }

  async cancelRun(runId: string): Promise<WorkflowRunRecord> {
    const run = this.store.getWorkflowRun(runId);
    if (!run) throw new Error("找不到这次工作流运行。");
    if (!["running", "waiting_gate", "paused"].includes(run.status)) return run;

    const active = this.activeRuns.get(runId);
    if (active) {
      active.controller.abort();
      await active.done;
    }
    return this.store.cancelWorkflowRun(this.store.getWorkflowRun(runId) ?? run);
  }

  /**
   * Zero-polling Decision Gate wakeup hook:
   * Invoked immediately when a user resolves a `sourceType === "workflow"` gate in Needs You Inbox.
   */
  onGateResolved(gate: DecisionGateRecord): void {
    if (gate.sourceType !== "workflow" || !gate.resolution) return;
    const run = this.store.getWorkflowRun(gate.sourceId);
    if (!run || run.projectId !== gate.projectId || this.activeRuns.get(run.id)?.controller.signal.aborted ||
        !["waiting_gate", "running", "paused"].includes(run.status)) {
      throw new Error("工作流已结束或不再等待该决定。");
    }

    const waitingNode = run.nodes.find((n) => n.gateId === gate.id && n.status === "waiting_gate");
    if (!waitingNode) throw new Error("这条待决事项已不属于当前工作流。");

    if (run.workflowKind === "graph_v2") {
      this.store.runInTx(() => {
        const state = this.graphRuntime.resolve(run, waitingNode, gate);
        this.store.updateWorkflowRun(run.id, {
          status: run.status === "paused" ? "paused" : "running",
          nodes: run.nodes.map(n => n === waitingNode ? { ...n, ...state } : n),
        }, "workflow.gate.resumed");
      });
      return;
    }

    // Persist human choice in durable SQLite Step Journal
    this.store.upsertJournalEntry(run.id, waitingNode.nodeId, "completed", gate.resolution);

    const updatedNodes = run.nodes.map((n) =>
      n.nodeId === waitingNode.nodeId
        ? {
            ...n,
            status: "completed" as const,
            output: gate.resolution,
            outputPreview: `Decision: ${gate.resolution!.optionId}${gate.resolution!.note ? ` (${gate.resolution!.note})` : ""}`,
            completedAt: new Date().toISOString(),
          }
        : n
    );

    this.store.updateWorkflowRun(
      run.id,
      {
        status: run.status === "paused" ? "paused" : "running",
        nodes: updatedNodes,
      },
      "workflow.gate.resumed"
    );
  }

  driveRun(runId: string): void {
    if (this.closing) return;
    // A subscriber can answer a gate or resume as soon as the state commits,
    // before the pass which published it has left its finally block.
    const active = this.activeRuns.get(runId);
    if (active) {
      active.wake = true;
      return;
    }
    const run = this.store.getWorkflowRun(runId);
    if (!run || run.status !== "running") return;

    const def = this.store.getRunDefinition(run.id);
    if (!def) {
      this.store.updateWorkflowRun(runId, {
        status: "failed",
        error: "无法确认运行时的工作流版本，请检查当前定义并重新运行。",
      });
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const done = Promise.resolve().then(async () => {
      if (signal.aborted) return;
      if (def.kind === "json_dag" || def.kind === "graph_v2") {
        await this.executeJsonDagRun(runId, def, signal);
      } else {
        await this.executeTsCodeRun(runId, def, signal);
      }
    }).catch(error => {
      if (!signal.aborted && this.store.getWorkflowRun(runId)) {
        this.store.updateWorkflowRun(runId, {
          status: "paused", error: error instanceof Error ? error.message : String(error),
        }, "workflow.run.paused");
      }
    }).finally(() => {
      const wake = this.activeRuns.get(runId)?.wake;
      this.activeRuns.delete(runId);
      if (wake && !signal.aborted) this.driveRun(runId);
    });
    this.activeRuns.set(runId, { controller, done });
  }

  private async resolveNodeWorktree(
    run: WorkflowRunRecord,
    nodeId: string,
    strategy?: "inherit" | "isolated_child"
  ): Promise<{ worktreeId: string; cwd: string }> {
    const baseWt = this.store.getWorktree(run.worktreeId);
    if (!baseWt) {
      throw new Error(`Base worktree not found: ${run.worktreeId}`);
    }
    if (strategy !== "isolated_child") {
      return { worktreeId: baseWt.id, cwd: baseWt.path };
    }

    const project = this.store.getProject(run.projectId);
    if (!project?.isGitRepo) {
      throw new Error("此节点需要独立 Git 工作树，无法在普通文件夹中执行。");
    }

    const childWt = await this.worktrees.createIsolatedWorktree({
      project,
      name: `wf-${slugify(nodeId)}`,
      baseRef: baseWt.baseCommit !== "UNBORN" ? baseWt.baseCommit : project.defaultBranch,
      parentWorktreeId: baseWt.id,
      comment: `Workflow "${run.workflowName}" node "${nodeId}"`,
    });
    this.store.insertWorktree(childWt);
    return { worktreeId: childWt.id, cwd: childWt.path };
  }

  private async executeJsonDagRun(
    runId: string,
    def: WorkflowDefinitionRecord,
    signal: AbortSignal
  ): Promise<void> {
    const defMap = new Map(def.nodes.map((n) => [n.id, n]));

    const patchNode = (nodeId: string, patch: Partial<WorkflowNodeRunState>) => {
      if (signal.aborted) return;
      const cur = this.store.getWorkflowRun(runId);
      if (!cur) return;
      const nextNodes = cur.nodes.map((n) => (n.nodeId === nodeId ? { ...n, ...patch } : n));
      this.store.updateWorkflowRun(runId, { nodes: nextNodes });
    };

    const runSingleNode = async (nodeId: string): Promise<void> => {
      if (signal.aborted) return;
      const curRun = this.store.getWorkflowRun(runId)!;
      const nodeDef = defMap.get(nodeId)!;
      if (def.kind === "graph_v2") {
        await this.graphRuntime.execute(curRun, def, nodeId, patchNode, signal);
        return;
      }

      // Durable Checkpoint Hit: never re-run already-settled node!
      const cached = this.store.getJournalEntry(runId, nodeId);
      if (cached && cached.status === "completed") {
        patchNode(nodeId, {
          status: "completed",
          output: cached.output,
          outputPreview:
            typeof cached.output === "string"
              ? cached.output.slice(0, 260)
              : JSON.stringify(cached.output ?? "").slice(0, 260),
        });
        return;
      }

      const startedAt = new Date().toISOString();
      patchNode(nodeId, { status: "running", startedAt, error: undefined });

      try {
        if (nodeDef.kind === "agent_task") {
          const { worktreeId, cwd } = await this.resolveNodeWorktree(
            curRun,
            nodeId,
            nodeDef.worktreeStrategy
          );
          signal.throwIfAborted();
          patchNode(nodeId, { worktreeId });

          const providerId = (nodeDef.config.providerId ?? "mock") as AgentProviderId;
          const policy = (nodeDef.config.policy ?? "worktree_write") as PermissionPolicy;
          if (policy !== "plan_readonly" && policy !== "worktree_write")
            throw new Error("工作流节点只支持只读规划或工作区可写权限");
          const adapter = this.adapters.get(providerId);

          // Collect upstream outputs as context for downstream nodes
          const upstreamNotes = nodeDef.dependsOn
            .map((depId) => {
              const depState = this.store.getWorkflowRun(runId)?.nodes.find((n) => n.nodeId === depId);
              return depState?.outputPreview ? `[${depId}]: ${depState.outputPreview}` : "";
            })
            .filter(Boolean)
            .join("\n");

          const prompt = [
            nodeDef.config.prompt || nodeDef.config.description || nodeDef.title,
            upstreamNotes ? `\nUpstream Node Outputs:\n${upstreamNotes}` : "",
          ]
            .filter(Boolean)
            .join("\n");

          const res = await adapter.runTurn(
            {
              sessionId: `wf-${runId}-${nodeId}`,
              providerId,
              cwd,
              policy,
              prompt,
            },
            () => {},
            signal
          );

          signal.throwIfAborted();
          const output = { outputText: res.outputText, worktreeId };
          this.store.upsertJournalEntry(runId, nodeId, "completed", output);
          patchNode(nodeId, {
            status: "completed",
            worktreeId,
            output,
            outputPreview: res.outputText.slice(0, 280),
            completedAt: new Date().toISOString(),
          });
          return;
        }

        if (nodeDef.kind === "shell_verify") {
          const { worktreeId, cwd } = await this.resolveNodeWorktree(curRun, nodeId, nodeDef.worktreeStrategy);
          signal.throwIfAborted();
          patchNode(nodeId, { worktreeId });
          const cmd = String(nodeDef.config.command || "npm test");
          const res = await runCommand(cwd, cmd, signal);
          signal.throwIfAborted();
          if (!res.ok) {
            throw new Error(`Command "${cmd}" failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
          }
          this.store.upsertJournalEntry(runId, nodeId, "completed", res);
          patchNode(nodeId, {
            status: "completed",
            worktreeId,
            output: res,
            outputPreview: res.stdout.slice(-260) || `Exited 0 (${cmd})`,
            completedAt: new Date().toISOString(),
          });
          return;
        }

        if (nodeDef.kind === "decision_gate") {
          const choices = Array.isArray(nodeDef.config.choices) && nodeDef.config.choices.length > 0
            ? nodeDef.config.choices.map(String)
            : ["Approve", "Reject"];

          const evidence = nodeDef.dependsOn
            .map((depId) => {
              const dep = this.store.getWorkflowRun(runId)?.nodes.find((n) => n.nodeId === depId);
              return dep ? `[${dep.title}] status=${dep.status} | ${dep.outputPreview ?? ""}` : "";
            })
            .filter(Boolean)
            .join("\n");

          const gate: DecisionGateRecord = {
            id: randomUUID(),
            projectId: curRun.projectId,
            sourceType: "workflow",
            sourceId: runId,
            title: `${curRun.workflowName} · ${nodeDef.title}`,
            question: String(nodeDef.config.question || `Confirm step "${nodeDef.title}"?`),
            options: choices.map((c, idx) => ({
              id: c,
              label: c,
              recommended: idx === 0,
            })),
            evidenceSummary: evidence || undefined,
            status: "needs_you",
            createdAt: new Date().toISOString(),
          };
          this.store.runInTx(() => {
            this.store.insertDecisionGate(gate);
            patchNode(nodeId, {
              status: "waiting_gate",
              gateId: gate.id,
              outputPreview: `Waiting in Needs You (${choices.join(" / ")})`,
            });
          });
          return;
        }

        // Preserve the legacy placeholder behavior only for known v1 placeholders.
        if (nodeDef.kind !== "code_step" && nodeDef.kind !== "team_round") throw new Error("未知的工作流节点类型。");
        const output = { note: `Completed ${nodeDef.title}` };
        this.store.upsertJournalEntry(runId, nodeId, "completed", output);
        patchNode(nodeId, {
          status: "completed",
          output,
          outputPreview: output.note,
          completedAt: new Date().toISOString(),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        patchNode(nodeId, {
          status: "failed",
          error: message,
          completedAt: new Date().toISOString(),
        });
      }
    };

    // Wave-based concurrent DAG scheduler
    while (!signal.aborted) {
      const cur = this.store.getWorkflowRun(runId);
      if (!cur || cur.status === "canceled") return;

      if (def.graph) {
        let skipped = false;
        const nodes = cur.nodes.map(n => {
          if (n.status !== "pending" && n.status !== "ready") return n;
          const reason = graphSkipReason(def.graph!, cur, n.nodeId);
          if (!reason) return n;
          skipped = true;
          return { ...n, status: "skipped" as const, outputPreview: reason };
        });
        if (skipped) {
          this.store.updateWorkflowRun(runId, { nodes });
          continue;
        }
      }
      const completedIds = new Set(
        cur.nodes.filter((n) => n.status === "completed").map((n) => n.nodeId)
      );
      const runnable = cur.nodes.filter(
        (n) =>
          (n.status === "pending" || n.status === "ready") &&
          n.dependsOn.every((dep) => completedIds.has(dep))
      );

      if (runnable.length === 0) {
        const hasFailed = cur.nodes.some((n) => n.status === "failed");
        const hasWaitingGate = cur.nodes.some((n) => n.status === "waiting_gate");
        const allCompleted = cur.nodes.every((n) => n.status === "completed" || (def.graph && n.status === "skipped"));

        if (hasFailed) {
          const failedNode = cur.nodes.find((n) => n.status === "failed");
          this.store.updateWorkflowRun(
            runId,
            { status: "paused", error: failedNode?.error || "Step failed" },
            "workflow.run.paused"
          );
        } else if (hasWaitingGate) {
          this.store.updateWorkflowRun(runId, { status: "waiting_gate" }, "workflow.run.waiting_gate");
        } else if (allCompleted) {
          const resultSummary: Record<string, unknown> = {};
          for (const n of cur.nodes) resultSummary[n.nodeId] = n.output;
          this.store.updateWorkflowRun(
            runId,
            { status: "completed", result: resultSummary },
            "workflow.run.completed"
          );
        } else if (def.graph) {
          this.store.updateWorkflowRun(runId, { status: "paused", error: "存在无法满足的节点依赖。" }, "workflow.run.paused");
        }
        return;
      }

      const batch = runnable.slice(0, MAX_DAG_CONCURRENCY);
      await Promise.all(batch.map((n) => runSingleNode(n.nodeId)));
    }
  }

  private async executeTsCodeRun(
    runId: string,
    def: WorkflowDefinitionRecord,
    signal: AbortSignal
  ): Promise<void> {
    const curRun = this.store.getWorkflowRun(runId);
    if (!curRun) return;
    const baseWt = this.store.getWorktree(curRun.worktreeId);
    if (!baseWt) return;

    const upsertRunNode = (node: WorkflowNodeRunState) => {
      if (signal.aborted) return;
      const latest = this.store.getWorkflowRun(runId);
      if (!latest) return;
      const idx = latest.nodes.findIndex((n) => n.nodeId === node.nodeId);
      const nextNodes =
        idx === -1
          ? [...latest.nodes, node]
          : latest.nodes.map((n, i) => (i === idx ? { ...n, ...node } : n));
      this.store.updateWorkflowRun(runId, { nodes: nextNodes });
    };

    // A containing step can yield at ask() or exit early at stop(). Once
    // the script process has ended, those frames are no longer running.
    const finishNodes = (status: "pending" | "skipped" | "failed") =>
      this.store.getWorkflowRun(runId)!.nodes.map(n => n.status === "running" ? { ...n, status } : n);

    try {
      const result = await runTsWorkflowPass(
        {
          type: "flow.workflow.pass",
          source: def.tsSource || "",
          input: curRun.input,
          journal: this.store.listJournalEntries(runId),
        },
        signal,
        {
          saveJournal: (stepKey, status, output) =>
            this.store.upsertJournalEntry(runId, stepKey, status, output),
          upsertRunNode,
          setTitle: (title) => {
            if (!signal.aborted) this.store.updateWorkflowRun(runId, { title });
          },
          runShell: (childSignal, _stepKey, command) => runCommand(baseWt.path, command, childSignal),
          runAgent: async (childSignal, stepKey, opts) => {
            const runSnap = this.store.getWorkflowRun(runId)!;
            const { worktreeId, cwd } = await this.resolveNodeWorktree(
              runSnap,
              stepKey,
              opts.isolatedWorktree ? "isolated_child" : "inherit"
            );
            childSignal.throwIfAborted();
            const active = this.store.getWorkflowRun(runId)?.nodes.find(n => n.nodeId === stepKey);
            if (active) upsertRunNode({ ...active, worktreeId });
            const providerId = opts.provider ?? "mock";
            const policy = opts.policy ?? "plan_readonly";
            if (policy !== "plan_readonly" && policy !== "worktree_write")
              throw new Error("工作流只支持只读规划或工作区可写权限");
            const adapter = this.adapters.get(providerId);
            const res = await adapter.runTurn(
              {
                sessionId: `wf-ts-${runId}-${stepKey}`,
                providerId,
                model: opts.model,
                cwd,
                policy,
                prompt: opts.prompt,
              },
              () => {},
              childSignal
            );
            return { outputText: res.outputText, worktreeId };
          },
        }
      );

      if (signal.aborted) return;
      this.store.updateWorkflowRun(
        runId,
        { status: "completed", result: result ?? null, nodes: finishNodes("skipped") },
        "workflow.run.completed"
      );
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof SuspendForGateSignal) {
        const opts = err.question;
        const gate: DecisionGateRecord = {
          id: randomUUID(),
          projectId: curRun.projectId,
          sourceType: "workflow",
          sourceId: runId,
          title: opts.title,
          question: opts.question || opts.title,
          options: opts.choices.map((c, idx) =>
            typeof c === "string"
              ? { id: c, label: c, recommended: idx === 0 }
              : {
                  id: c.id || c.value || c.label || `opt-${idx}`,
                  label: c.label || c.value || c.id || `Option ${idx + 1}`,
                  description: c.description,
                  recommended: c.recommended,
                }
          ),
          evidenceSummary: opts.evidence,
          status: "needs_you",
          createdAt: new Date().toISOString(),
        };
        this.store.runInTx(() => {
          this.store.insertDecisionGate(gate);
          upsertRunNode({ ...err.node, gateId: gate.id });
          this.store.updateWorkflowRun(runId, {
            status: "waiting_gate", nodes: finishNodes("pending"),
          }, "workflow.run.waiting_gate");
        });
        return;
      }
      if (err instanceof WorkflowStopSignal) {
        this.store.updateWorkflowRun(
          runId,
          { status: "stopped", stopReason: err.reason, nodes: finishNodes("skipped") },
          "workflow.run.stopped"
        );
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.store.updateWorkflowRun(
        runId,
        { status: "paused", error: message, nodes: finishNodes("failed") },
        "workflow.run.paused"
      );
    }
  }

  async disposeAll(): Promise<void> {
    this.closing = true;
    const active = [...this.activeRuns.values()];
    for (const { controller } of active) controller.abort();
    await Promise.allSettled(active.map(run => run.done));
  }
}
