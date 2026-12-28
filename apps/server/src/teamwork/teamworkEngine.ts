import { createHash, randomUUID } from "node:crypto";
import { formatReply, type FlowCommand } from "@flow/shared";
import type {
  AgentProviderId,
  BotRoleType,
  DecisionGateRecord,
  PermissionPolicy,
  PlanRecord,
  RoleBotRecord,
  TeamDeliverableKind,
  TeamPipelineRoundRecord,
  TeamReviewPipelineRecord,
  TeamRoomMessageRecord,
  TeamRoomRecord,
} from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import type { GitWorktreeManager } from "../git/worktreeManager.js";
import type { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import { runCommand } from "../workflow/runCommand.js";

type RoomSend = Omit<Extract<FlowCommand, { type: "team.room.send" }>, "type">;

export interface TeamWorkEvents {
  onRoomMessagesUpdated: (roomId: string, messages: TeamRoomMessageRecord[]) => void;
}

const BUILTIN_ROLE_BOTS: Array<
  Omit<RoleBotRecord, "createdAt" | "updatedAt">
> = [
  {
    id: "bot-coordinator",
    name: "主管 Coordinator",
    role: "coordinator",
    providerId: "mock",
    policy: "plan_readonly",
    systemPrompt:
      "你是本次任务的唯一协调人，负责拆解目标、主持讨论、汇总证据与风险，不得直接修改业务代码或擅自发布。",
    memoryRules: [
      "每批交付只给出一份结构化总结，包含证据链接与未验证风险",
      "连续返工超过上限或遇到需求歧义时立即暂停升级到 Needs You",
    ],
    isBuiltin: true,
  },
  {
    id: "bot-architect",
    name: "架构师 Architect",
    role: "architect",
    providerId: "mock",
    policy: "plan_readonly",
    systemPrompt:
      "你负责评估模块边界、数据契约、扩展性与最小改动代价，指出隐蔽耦合与长期维护风险。",
    memoryRules: ["优先给出最小可行解与重构解的清晰利弊对比"],
    isBuiltin: true,
  },
  {
    id: "bot-implementer",
    name: "实现工程师 Implementer",
    role: "implementer",
    providerId: "mock",
    policy: "worktree_write",
    systemPrompt:
      "你在隔离的 Git Worktree 内完成最小、可验证的代码改动与单元测试，不得推送或合并主分支。",
    memoryRules: ["改动后必须运行验收命令并附真实输出"],
    isBuiltin: true,
  },
  {
    id: "bot-reviewer",
    name: "只读评审员 Reviewer",
    role: "reviewer",
    providerId: "mock",
    policy: "plan_readonly",
    systemPrompt:
      "你是独立只读评审员，只核查当前分支真实 Unified Git Diff 与测试证据，专门找反例与阻塞项，严禁修改任何文件。",
    memoryRules: [
      "分清阻塞项 (blockers) 与一般建议",
      "即使没有发现问题也要列出未验证的边界路径",
    ],
    isBuiltin: true,
  },
  {
    id: "bot-qa",
    name: "QA 验证员",
    role: "qa",
    providerId: "mock",
    policy: "plan_readonly",
    systemPrompt:
      "你负责设计边界回归测试矩阵（空输入、非法字符、并发冲突、回退路径），核实测试是否真能抓住原缺陷。",
    memoryRules: ["区分实测证据与假设推演"],
    isBuiltin: true,
  },
];

function parseReviewerJson(rawText: string): {
  verdict: "approved" | "changes_requested";
  blockers: string[];
  summary: string;
} {
  const candidates: string[] = [];
  const fenced = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const first = rawText.indexOf("{");
  const last = rawText.lastIndexOf("}");
  if (first !== -1 && last > first) {
    candidates.push(rawText.slice(first, last + 1));
  }
  for (const snippet of candidates) {
    try {
      const obj = JSON.parse(snippet) as {
        verdict?: string;
        blockers?: unknown[];
        summary?: string;
      };
      const blockers = Array.isArray(obj.blockers) ? obj.blockers.map(String) : [];
      const verdict =
        obj.verdict === "approved" && blockers.length === 0 ? "approved" : "changes_requested";
      return {
        verdict,
        blockers,
        summary: typeof obj.summary === "string" ? obj.summary : rawText.slice(0, 300),
      };
    } catch {
      // try next
    }
  }
  const hasApproved = /\bapproved\b/i.test(rawText) && !/changes_requested|blocker/i.test(rawText);
  return {
    verdict: hasApproved ? "approved" : "changes_requested",
    blockers: hasApproved ? [] : [rawText.slice(0, 260) || "Reviewer requested changes"],
    summary: rawText.slice(0, 320),
  };
}

export class TeamWorkEngine {
  private discussions = new Map<string, { controller: AbortController; done: Promise<unknown> }>();
  private pipelines = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private verificationShutdown = new AbortController();
  private closing = false;

  constructor(
    private readonly store: FlowSqliteStore,
    private readonly worktrees: GitWorktreeManager,
    private readonly adapters: AgentAdapterRegistry,
    private readonly events: TeamWorkEvents
  ) {
    this.ensureBuiltinBots();
  }

  private ensureBuiltinBots(): void {
    const existing = this.store.listRoleBots();
    if (existing.length > 0) return;
    const now = new Date().toISOString();
    for (const b of BUILTIN_ROLE_BOTS) {
      this.store.upsertRoleBot({ ...b, createdAt: now, updatedAt: now }, false);
    }
  }

  saveBot(params: {
    id?: string;
    name: string;
    role: BotRoleType;
    providerId: AgentProviderId;
    model?: string;
    policy: PermissionPolicy;
    systemPrompt: string;
    memoryRules?: string[];
  }): RoleBotRecord {
    if (params.policy !== "plan_readonly" && params.policy !== "worktree_write")
      throw new Error("Bot 只支持只读规划或工作区可写权限");
    const existing = params.id ? this.store.getRoleBot(params.id) : undefined;
    const now = new Date().toISOString();
    const bot: RoleBotRecord = {
      id: existing?.id ?? `bot-${randomUUID().slice(0, 8)}`,
      name: params.name.trim(),
      role: params.role,
      providerId: params.providerId,
      model: params.model?.trim() || undefined,
      policy: params.policy,
      systemPrompt: params.systemPrompt.trim(),
      memoryRules: (params.memoryRules ?? existing?.memoryRules ?? []).filter((r) => r.trim().length > 0),
      isBuiltin: existing?.isBuiltin ?? false,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.store.upsertRoleBot(bot, true);
    return bot;
  }

  deleteBot(botId: string): void {
    const bot = this.store.getRoleBot(botId);
    if (bot?.isBuiltin) {
      throw new Error("Built-in Role Bots cannot be deleted (you can customize their provider, prompt, or memory rules).");
    }
    if (this.store.hasBotConversations(botId)) throw new Error("此 Bot 仍有关联会话或群聊，请先处理这些聊天。");
    this.store.deleteRoleBot(botId);
  }

  private async runShellVerify(
    cwd: string,
    command: string
  ): Promise<{ passed: boolean; output: string }> {
    const { ok, stdout, stderr, exitCode } = await runCommand(cwd, command, this.verificationShutdown.signal);
    return {
      passed: ok,
      output: [stdout, stderr].filter(Boolean).join("\n").slice(-2500) || `Exited ${exitCode}`,
    };
  }

  /**
   * Computes a cryptographic fingerprint of all modified & untracked files in a worktree
   * to enforce hard read-only safety during independent Reviewer audits.
   */
  private async computeWorktreeFingerprint(worktreeId: string): Promise<string> {
    const wt = this.store.getWorktree(worktreeId)!;
    const snap = await this.worktrees.getDiffSnapshot(wt);
    return createHash("sha256")
      .update(JSON.stringify(snap.changedFiles))
      .update("\n")
      .update(snap.unifiedDiff)
      .digest("hex");
  }

  /**
   * Topology A: Supervisor + Isolated Worktree Writer + Independent Cross-Model Read-Only Reviewer
   * Enforces:
   * 1. Isolated Git Worktree checkout
   * 2. Hard Git-fingerprint read-only tamper guard on Reviewer
   * 3. Circuit breaker (`maxReworkRounds`, default 2) escalating directly to Needs You Inbox
   */
  async startReviewPipeline(params: {
    projectId: string;
    worktreeId: string;
    title: string;
    objective: string;
    allowedScope?: string;
    verifyCommand?: string;
    coordinatorBotId: string;
    writerBotId: string;
    reviewerBotId: string;
    maxReworkRounds?: number;
  }): Promise<TeamReviewPipelineRecord> {
    const project = this.store.getProject(params.projectId);
    if (!project) throw new Error(`Project not found: ${params.projectId}`);
    const baseWt = this.store.getWorktree(params.worktreeId);
    if (!baseWt || baseWt.projectId !== project.id) throw new Error("请选择当前项目的工作区。");
    if (!project.isGitRepo) {
      throw new Error("团队评审需要有提交记录的 Git 仓库，无法在此项目创建独立工作树。");
    }

    const coordinator = this.store.getRoleBot(params.coordinatorBotId);
    const writer = this.store.getRoleBot(params.writerBotId);
    const reviewer = this.store.getRoleBot(params.reviewerBotId);
    if (!coordinator || !writer || !reviewer) {
      throw new Error("Coordinator, Writer, and Reviewer bots must all exist.");
    }

    if (writer.policy !== "worktree_write") throw new Error("实现者需要工作区可写权限，请选择可写的 Bot。");
    const workWt = await this.worktrees.createIsolatedWorktree({
      project,
      name: `team-${params.title.slice(0, 24)}`,
      baseRef: baseWt.baseCommit === "UNBORN" ? project.defaultBranch : baseWt.baseCommit,
      parentWorktreeId: baseWt.id,
      comment: `TeamWork Pipeline: ${params.title}`,
    });
    this.store.insertWorktree(workWt);
    if (this.closing) throw new Error("服务正在关闭，未启动团队评审。");

    const now = new Date().toISOString();
    const pipeline: TeamReviewPipelineRecord = {
      id: randomUUID(),
      projectId: project.id,
      worktreeId: workWt.id,
      title: params.title.trim(),
      objective: params.objective.trim(),
      allowedScope: params.allowedScope?.trim() || undefined,
      verifyCommand: params.verifyCommand?.trim() || "npm test",
      coordinatorBotId: coordinator.id,
      writerBotId: writer.id,
      reviewerBotId: reviewer.id,
      maxReworkRounds: Math.max(1, Math.min(5, params.maxReworkRounds ?? 2)),
      currentRound: 0,
      status: "running",
      rounds: [],
      createdAt: now,
      updatedAt: now,
    };

    this.store.insertTeamPipeline(pipeline);
    const controller = new AbortController();
    const done = this.executePipelineLoop(pipeline.id, controller.signal)
      .finally(() => this.pipelines.delete(pipeline.id));
    this.pipelines.set(pipeline.id, { controller, done });
    return this.store.getTeamPipeline(pipeline.id) ?? pipeline;
  }

  private async executePipelineLoop(pipelineId: string, signal: AbortSignal): Promise<void> {
    const initial = this.store.getTeamPipeline(pipelineId);
    if (!initial) return;
    const wt = this.store.getWorktree(initial.worktreeId);
    if (!wt) return;

    const reviewer = this.store.getRoleBot(initial.reviewerBotId)!;
    const coordinator = this.store.getRoleBot(initial.coordinatorBotId)!;

    let priorBlockers: string[] = [];
    const rounds: TeamPipelineRoundRecord[] = [];

    try {
      for (let round = 1; round <= initial.maxReworkRounds; round++) {
        this.store.updateTeamPipeline(pipelineId, { currentRound: round });

        // 1. Writer implements or reworks inside isolated worktree
        // Permissions may have changed while provisioning the checkout or reviewing a previous round.
        const writer = this.store.getRoleBot(initial.writerBotId);
        if (writer?.policy !== "worktree_write") throw new Error("实现者已不可用或失去工作区写入权限，评审已停止。");
        const writerAdapter = this.adapters.get(writer.providerId);
        const writerPrompt = [
          "[FLOW_TEAM_WRITER]",
          `[ROUND:${round}]`,
          `Objective: ${initial.objective}`,
          initial.allowedScope ? `Allowed Scope: ${initial.allowedScope}` : "",
          writer.memoryRules.length > 0 ? `Rules:\n- ${writer.memoryRules.join("\n- ")}` : "",
          priorBlockers.length > 0
            ? `Previous Reviewer Blockers to Fix:\n- ${priorBlockers.join("\n- ")}`
            : "",
          `After editing, verify with: ${initial.verifyCommand}`,
        ]
          .filter(Boolean)
          .join("\n");

        const writerRes = await writerAdapter.runTurn(
          {
            sessionId: `team-writer-${pipelineId}-r${round}`,
            providerId: writer.providerId,
            model: writer.model,
            cwd: wt.path,
            policy: writer.policy,
            systemPrompt: writer.systemPrompt,
            prompt: writerPrompt,
          },
          () => {},
          signal
        );

        // 2. Deterministic verification & exact Git Diff capture
        signal.throwIfAborted();
        const verify = await this.runShellVerify(wt.path, initial.verifyCommand);
        signal.throwIfAborted();
        const diffSnap = await this.worktrees.getDiffSnapshot(wt);
        const diffSummary = `${diffSnap.changedFiles.length} file(s): ${diffSnap.changedFiles
          .map((f) => `${f.status} ${f.path} (+${f.additions}/-${f.deletions})`)
          .join(", ") || "no changes"}`;

        // 3. Capture Pre-Review Worktree Tamper Fingerprint (Hard Read-Only Guard!)
        const fingerprintBefore = await this.computeWorktreeFingerprint(wt.id);

        // 4. Independent Read-Only Reviewer audits exact Unified Diff + Test Evidence
        const reviewerAdapter = this.adapters.get(reviewer.providerId);
        const reviewerPrompt = [
          "[FLOW_TEAM_REVIEWER]",
          `[ROUND:${round}]`,
          initial.objective,
          "You are an INDEPENDENT READ-ONLY REVIEWER. Do NOT modify any files.",
          `Verification (${initial.verifyCommand}) passed=${verify.passed}:\n${verify.output}`,
          `Diff Summary: ${diffSummary}`,
          `Unified Diff:\n${diffSnap.unifiedDiff.slice(0, 6000) || "(empty diff)"}`,
          'Respond ONLY with JSON: {"verdict":"approved"|"changes_requested","blockers":["..."],"summary":"..."}',
        ].join("\n\n");

        signal.throwIfAborted();
        const reviewerRes = await reviewerAdapter.runTurn(
          {
            sessionId: `team-reviewer-${pipelineId}-r${round}`,
            providerId: reviewer.providerId,
            model: reviewer.model,
            cwd: wt.path,
            policy: "plan_readonly",
            systemPrompt: reviewer.systemPrompt,
            prompt: reviewerPrompt,
          },
          () => {},
          signal
        );

        // 5. Verify Post-Review Tamper Fingerprint: detect ANY unauthorized file mutation by Reviewer!
        const fingerprintAfter = await this.computeWorktreeFingerprint(wt.id);
        signal.throwIfAborted();
        if (fingerprintAfter !== fingerprintBefore) {
          const violationRound: TeamPipelineRoundRecord = {
            roundNumber: round,
            writerSummary: writerRes.outputText.slice(0, 400),
            verifyCommand: initial.verifyCommand,
            verifyPassed: verify.passed,
            verifyOutput: verify.output,
            diffSummary,
            reviewerVerdict: "policy_violation",
            blockers: [
              `Read-Only Policy Violation: Reviewer "${reviewer.name}" modified files inside worktree "${wt.branch}"!`,
            ],
            reviewerReport: reviewerRes.outputText.slice(0, 400),
            completedAt: new Date().toISOString(),
          };
          rounds.push(violationRound);

          const gate: DecisionGateRecord = {
            id: randomUUID(),
            projectId: initial.projectId,
            sourceType: "teamwork",
            sourceId: pipelineId,
            title: `安全拦截：只读评审员越权修改文件 (${initial.title})`,
            question: `只读评审员 "${reviewer.name}" 在 Round ${round} 审查期间改变了工作区文件指纹。流水线已立即中止，请决定如何处置：`,
            options: [
              { id: "inspect_and_revert", label: "接管工作树，检查差异并手动回退", recommended: true },
              { id: "abort_pipeline", label: "终止评审，保留工作树待手动清理" },
            ],
            evidenceSummary: `Worktree: ${wt.branch}\nBefore SHA: ${fingerprintBefore.slice(0, 12)}\nAfter SHA: ${fingerprintAfter.slice(0, 12)}`,
            status: "needs_you",
            createdAt: new Date().toISOString(),
          };
          this.escalate(gate, rounds, "team.pipeline.policy_violation");
          return;
        }

        const parsedReview = parseReviewerJson(reviewerRes.outputText);
        // Verification failure automatically forces changes_requested even if LLM was lenient
        const finalVerdict =
          verify.passed && parsedReview.verdict === "approved"
            ? "approved"
            : "changes_requested";
        const blockers = verify.passed
          ? parsedReview.blockers
          : [`Verification "${initial.verifyCommand}" failed.`, ...parsedReview.blockers];

        rounds.push({
          roundNumber: round,
          writerSummary: writerRes.outputText.slice(0, 500),
          verifyCommand: initial.verifyCommand,
          verifyPassed: verify.passed,
          verifyOutput: verify.output,
          diffSummary,
          reviewerVerdict: finalVerdict,
          blockers,
          reviewerReport: parsedReview.summary,
          completedAt: new Date().toISOString(),
        });

        this.store.updateTeamPipeline(pipelineId, { rounds });

        if (finalVerdict === "approved") {
          const finalReport = [
            `[${coordinator.name} 汇总报告 · PASSED on Round ${round}/${initial.maxReworkRounds}]`,
            `- 隔离分支: ${wt.branch}`,
            `- 变更摘要: ${diffSummary}`,
            `- 自动验收 (${initial.verifyCommand}): PASSED`,
            `- 评审结论 (${reviewer.name}): ${parsedReview.summary}`,
          ].join("\n");
          this.store.updateTeamPipeline(
            pipelineId,
            { status: "approved", rounds, finalReport },
            "team.pipeline.approved"
          );
          return;
        }

        priorBlockers = blockers;
      }

      // Circuit Breaker Tripped: Reached maxReworkRounds without approval -> Escalate to Needs You!
      const gate: DecisionGateRecord = {
        id: randomUUID(),
        projectId: initial.projectId,
        sourceType: "teamwork",
        sourceId: pipelineId,
        title: `返工熔断升级 (${initial.title}) · 已达 ${initial.maxReworkRounds} 轮上限`,
        question: `经过 ${initial.maxReworkRounds} 轮评审，${reviewer.name} 仍有未解决的意见。请选择如何处理分支 ${wt.branch}。`,
        options: [
          { id: "take_over_cli", label: "接管隔离工作树，手动修复", recommended: true },
          { id: "accept_with_risk", label: "豁免剩余风险并采纳当前改动" },
          { id: "discard_worktree", label: "放弃本轮方案，保留工作树待手动清理",
            description: "可在团队协作中检查差异后移除工作树。Git 分支将保留。" },
        ],
        evidenceSummary: rounds
          .map(
            (r) =>
              `Round ${r.roundNumber}: verify=${r.verifyPassed} | verdict=${r.reviewerVerdict} | blockers=${r.blockers.join("; ")}`
          )
          .join("\n"),
        status: "needs_you",
        createdAt: new Date().toISOString(),
      };
      this.escalate(gate, rounds, "team.pipeline.circuit_breaker");
    } catch (err) {
      const msg = signal.aborted ? "服务已关闭，评审中断。请检查工作树中的改动后重新发起评审。" :
        err instanceof Error ? err.message : String(err);
      this.store.updateTeamPipeline(
        pipelineId,
        { status: "failed", error: msg, rounds },
        "team.pipeline.failed"
      );
    }
  }

  private escalate(gate: DecisionGateRecord, rounds: TeamPipelineRoundRecord[], event: string): void {
    this.store.runInTx(() => {
      this.store.insertDecisionGate(gate);
      this.store.updateTeamPipeline(gate.sourceId, { status: "escalated_gate", gateId: gate.id, rounds }, event);
    });
  }

  /**
   * Topology B: Moderated Bot Group Room (Orca Group Room + Round Cap + Single Deliverable)
   */
  createRoom(params: {
    projectId: string;
    worktreeId: string;
    name: string;
    topic: string;
    moderatorBotId: string;
    memberBotIds: string[];
    maxRounds?: number;
    deliverableKind: TeamDeliverableKind;
  }): TeamRoomRecord {
    const wt = this.store.getWorktree(params.worktreeId);
    if (!wt || wt.projectId !== params.projectId) throw new Error("群聊需要有效的项目工作区。");
    if (!params.name.trim() || !params.topic.trim()) throw new Error("请填写群聊名称与讨论主题。");
    const moderator = this.store.getRoleBot(params.moderatorBotId);
    if (!moderator) throw new Error(`Moderator bot not found: ${params.moderatorBotId}`);

    const uniqueMembers = Array.from(new Set([params.moderatorBotId, ...params.memberBotIds]));
    for (const id of uniqueMembers) {
      if (!this.store.getRoleBot(id)) {
        throw new Error(`Room member bot not found: ${id}`);
      }
    }

    const now = new Date().toISOString();
    const room: TeamRoomRecord = {
      id: randomUUID(),
      projectId: params.projectId,
      worktreeId: params.worktreeId,
      name: params.name.trim(),
      topic: params.topic.trim(),
      moderatorBotId: params.moderatorBotId,
      memberBotIds: uniqueMembers,
      maxRounds: Math.max(1, Math.min(6, params.maxRounds ?? 2)),
      currentRound: 0,
      deliverableKind: params.deliverableKind,
      status: "idle",
      createdAt: now,
      updatedAt: now,
    };

    this.store.insertTeamRoom(room);
    this.store.insertTeamRoomMessage({
      id: randomUUID(),
      roomId: room.id,
      round: 0,
      senderType: "system",
      senderName: "Flow",
      mentionedBotIds: [],
      content: `${moderator.name} 主持讨论，共 ${room.maxRounds} 轮，结束后${room.deliverableKind === "plan" ? "生成计划" :
        room.deliverableKind === "report" ? "汇总讨论结果" : "提交给你决策"}。`,
      createdAt: now,
    });
    return room;
  }

  listRoomMessages(roomId: string): TeamRoomMessageRecord[] {
    return this.store.listTeamRoomMessages(roomId);
  }

  deleteRoom(roomId: string): void {
    if (this.discussions.has(roomId)) throw new Error("请先停止讨论。");
    this.store.deleteTeamRoom(roomId);
  }

  stopRoom(roomId: string): boolean {
    const discussion = this.discussions.get(roomId);
    discussion?.controller.abort();
    return Boolean(discussion);
  }

  async disposeAll() {
    this.closing = true;
    const rooms = [...this.discussions.values()];
    const pipelines = [...this.pipelines.values()];
    for (const room of rooms) room.controller.abort();
    for (const pipeline of pipelines) pipeline.controller.abort();
    // Let a short verification finish flushing its output, but do not start a review
    // or keep the application open for the full command timeout.
    const timer = setTimeout(() => this.verificationShutdown.abort(), 2500);
    try {
      await Promise.allSettled([...rooms, ...pipelines].map(task => task.done));
    } finally {
      clearTimeout(timer);
    }
  }

  onGateResolved(gate: DecisionGateRecord) {
    if (gate.sourceType !== "teamwork" || !gate.resolution) return;
    const pipeline = this.store.getTeamPipeline(gate.sourceId);
    if (pipeline && pipeline.projectId === gate.projectId && pipeline.gateId === gate.id && pipeline.status === "escalated_gate") {
      const choice = gate.resolution.optionId;
      const branch = this.store.getWorktree(pipeline.worktreeId)?.branch ?? "原工作区";
      let status: TeamReviewPipelineRecord["status"];
      let summary: string;
      switch (choice) {
        case "accept_with_risk":
          status = "approved";
          summary = "已人工接受评审风险。改动留在当前工作树，尚未合并。";
          break;
        case "take_over_cli":
        case "inspect_and_revert":
          status = "handed_off";
          summary = choice === "take_over_cli" ? "已转为人工接管。请在工作树中继续修复。" : "已停止自动评审。请检查差异并手动回退越权改动。";
          break;
        case "abort_pipeline":
        case "discard_worktree":
          status = "canceled";
          summary = "已放弃本轮方案。文件与分支均已保留，请检查差异后手动清理工作树。";
          break;
        default:
          throw new Error("无法识别这项评审决定。");
      }
      const finalReport = [branch, summary, gate.resolution.note].filter(Boolean).join("\n");
      this.store.updateTeamPipeline(pipeline.id, { status, finalReport }, "team.pipeline.decision");
      return;
    }
    const room = this.store.getTeamRoom(gate.sourceId);
    if (!room || room.projectId !== gate.projectId || room.deliverableGateId !== gate.id || room.status !== "escalated_gate") {
      throw new Error("团队任务已结束或不再等待该决定。");
    }
    const retry = gate.resolution?.optionId === "request_another_round";
    this.store.updateTeamRoom(room.id, retry ? {
      status: "idle", currentRound: room.maxRounds - 1, deliverableGateId: undefined,
      deliverableSummary: undefined,
    } : { status: "converged" }, "team.room.decision");
  }

  async sendRoomMessage(params: RoomSend): Promise<{ room: TeamRoomRecord; messages: TeamRoomMessageRecord[] }> {
    if (!params.message.trim()) throw new Error("消息不能为空。");
    if (this.discussions.has(params.roomId)) throw new Error("此群聊正在讨论中。");
    const controller = new AbortController();
    const done = this.discuss(params, controller.signal);
    this.discussions.set(params.roomId, { controller, done });
    try {
      return await done;
    } catch (error) {
      const room = this.store.getTeamRoom(params.roomId);
      if (room?.status === "running") {
        const stopped = controller.signal.aborted;
        const current = this.store.updateTeamRoom(room.id, {
          status: "idle", currentRound: Math.max(0, room.currentRound - 1),
        }, stopped ? "team.room.stopped" : "team.room.failed");
        this.store.insertTeamRoomMessage({
          id: randomUUID(), roomId: room.id, round: room.currentRound, senderType: "system",
          senderName: "Flow", content: stopped ? "已停止讨论" : "讨论中断，请检查智能体后重试。",
          mentionedBotIds: [], createdAt: new Date().toISOString(),
        });
        const messages = this.store.listTeamRoomMessages(room.id);
        this.events.onRoomMessagesUpdated(room.id, messages);
        if (stopped) return { room: current, messages };
      }
      throw error;
    } finally { this.discussions.delete(params.roomId); }
  }

  private async discuss(params: RoomSend, signal: AbortSignal) {
    const room = this.store.getTeamRoom(params.roomId);
    if (!room) throw new Error(`Team room not found: ${params.roomId}`);
    const wt = this.store.getWorktree(room.worktreeId);
    if (!wt) throw new Error(`Worktree not found: ${room.worktreeId}`);

    const members = room.memberBotIds
      .map((id) => this.store.getRoleBot(id))
      .filter((b): b is RoleBotRecord => Boolean(b));
    const moderator = this.store.getRoleBot(room.moderatorBotId);
    if (!moderator) throw new Error("群聊主持人不存在。");
    if (room.status === "escalated_gate" && params.triggerRounds !== false) throw new Error("请先处理群聊的待决事项。");
    // Attribute the selection to the stored speaker. Only the new message can mention members.
    let content = params.message.trim();
    const quotes = params.quotes ?? (params.quote && [params.quote]);
    if (quotes?.length) {
      const messages = new Map(this.store.listTeamRoomMessages(room.id).map(m => [m.id, m]));
      content = formatReply(content, quotes.map(({ messageId, text }) => {
        const source = messages.get(messageId);
        if (!source || source.senderType === "system" || typeof text !== "string" || !text.trim()) {
          throw new Error("引用的群聊消息无效，请重新选择。");
        }
        return { messageId, text, author: source.senderName };
      }));
    }
    if (room.status === "converged" && params.triggerRounds !== false) {
      Object.assign(room, this.store.updateTeamRoom(room.id, {
        status: "idle", currentRound: 0, deliverablePlanId: undefined, deliverableGateId: undefined,
        deliverableSummary: undefined,
      }, "team.room.reopened"));
    }

    // Resolve @mentions strictly within registered room members (Orca group session boundary!)
    const mentioned = members.filter((b) => {
      const lower = params.message.toLowerCase();
      return (
        lower.includes(`@${b.name.toLowerCase()}`) ||
        lower.includes(`@${b.role.toLowerCase()}`) ||
        lower.includes(`@${b.id.toLowerCase()}`)
      );
    });

    const humanMsg: TeamRoomMessageRecord = {
      id: randomUUID(),
      roomId: room.id,
      round: room.currentRound + 1,
      senderType: "human",
      senderName: "Human Lead",
      mentionedBotIds: mentioned.map((m) => m.id),
      content,
      createdAt: new Date().toISOString(),
    };
    this.store.insertTeamRoomMessage(humanMsg);
    this.events.onRoomMessagesUpdated(room.id, this.store.listTeamRoomMessages(room.id));

    if (params.triggerRounds === false) {
      return { room, messages: this.store.listTeamRoomMessages(room.id) };
    }

    this.store.updateTeamRoom(room.id, { status: "running" });

    // Execute bounded discussion rounds up to `room.maxRounds`
    const speakers =
      mentioned.length > 0
        ? mentioned
        : members.filter((m) => m.id !== moderator.id).length > 0
          ? members.filter((m) => m.id !== moderator.id)
          : [moderator];

    let roundCounter = room.currentRound;
    const roundsToRun = mentioned.length > 0 ? 1 : Math.max(1, room.maxRounds - room.currentRound);

    for (let step = 0; step < roundsToRun && roundCounter < room.maxRounds; step++) {
      roundCounter += 1;
      this.store.updateTeamRoom(room.id, { currentRound: roundCounter });

      for (const bot of speakers) {
        const transcriptSoFar = this.store
          .listTeamRoomMessages(room.id)
          .slice(-8)
          .map((m) => `[R${m.round} ${m.senderName}]: ${m.content}`)
          .join("\n");

        const adapter = this.adapters.get(bot.providerId);
        signal.throwIfAborted();
        const res = await adapter.runTurn(
          {
            sessionId: `team-room-${room.id}-${bot.id}-r${roundCounter}`,
            providerId: bot.providerId,
            model: bot.model,
            cwd: wt.path,
            policy: "plan_readonly",
            systemPrompt: [bot.systemPrompt, ...bot.memoryRules].join("\n"),
            prompt: [
              "[FLOW_TEAM_GROUP]",
              `[BOT_ROLE:${bot.role}]`,
              `[BOT_NAME:${bot.name}]`,
              `[ROUND:${roundCounter}]`,
              `Room Topic: ${room.topic}`,
              `Recent Discussion:\n${transcriptSoFar}`,
              "Give one concise, actionable contribution strictly within your role boundary.",
            ].join("\n\n"),
          },
          () => {},
          signal
        );

        signal.throwIfAborted();
        this.store.insertTeamRoomMessage({
          id: randomUUID(),
          roomId: room.id,
          round: roundCounter,
          senderType: "bot",
          senderBotId: bot.id,
          senderName: bot.name,
          senderRole: bot.role,
          mentionedBotIds: [],
          content: res.outputText.trim(),
          createdAt: new Date().toISOString(),
        });
        this.events.onRoomMessagesUpdated(room.id, this.store.listTeamRoomMessages(room.id));
      }
    }

    // Moderator Convergence: enforce Single Deliverable when maxRounds reached
    let updatedRoom = this.store.getTeamRoom(room.id)!;
    if (roundCounter >= room.maxRounds) {
      const fullLog = this.store
        .listTeamRoomMessages(room.id)
        .map((m) => `[R${m.round} ${m.senderName}]: ${m.content}`)
        .join("\n");

      const modAdapter = this.adapters.get(moderator.providerId);
      signal.throwIfAborted();
      const synthRes = await modAdapter.runTurn(
        {
          sessionId: `team-room-synth-${room.id}`,
          providerId: moderator.providerId,
          model: moderator.model,
          cwd: wt.path,
          policy: "plan_readonly",
          systemPrompt: [moderator.systemPrompt, ...moderator.memoryRules].join("\n"),
          prompt: [
            "[FLOW_TEAM_GROUP]",
            "[MODERATOR_SYNTHESIS]",
            `[BOT_ROLE:${moderator.role}]`,
            `[BOT_NAME:${moderator.name}]`,
            `[ROUND:${roundCounter}]`,
            `Topic: ${room.topic}`,
            `Discussion Transcript:\n${fullLog}`,
            'Synthesize ONE final structured deliverable as JSON: {"title":"...","summary":"...","steps":[{"title":"...","description":"...","targetFiles":["..."],"verificationCommand":"npm test"}],"risks":["..."]}',
          ].join("\n\n"),
        },
        () => {},
        signal
      );

      signal.throwIfAborted();
      let parsedTitle = `${room.name} · 共识方案`;
      let parsedSummary = synthRes.outputText.slice(0, 400);
      let parsedSteps: PlanRecord["steps"] = [];
      let parsedRisks: string[] = [];

      try {
        const first = synthRes.outputText.indexOf("{");
        const last = synthRes.outputText.lastIndexOf("}");
        if (first !== -1 && last > first) {
          const obj = JSON.parse(synthRes.outputText.slice(first, last + 1)) as {
            title?: string;
            summary?: string;
            steps?: Array<{
              title?: string;
              description?: string;
              targetFiles?: string[];
              verificationCommand?: string;
            }>;
            risks?: string[];
          };
          if (obj.title) parsedTitle = obj.title;
          if (obj.summary) parsedSummary = obj.summary;
          if (Array.isArray(obj.steps)) {
            parsedSteps = obj.steps.map((s, idx) => ({
              id: randomUUID(),
              order: idx + 1,
              title: String(s.title || `Step ${idx + 1}`),
              description: String(s.description || ""),
              targetFiles: Array.isArray(s.targetFiles) ? s.targetFiles.map(String) : [],
              verificationCommand: s.verificationCommand,
              decision: "pending",
            }));
          }
          if (Array.isArray(obj.risks)) parsedRisks = obj.risks.map(String);
        }
      } catch {
        // Fallback to plain summary
      }

      if (parsedSteps.length === 0) {
        parsedSteps = [
          {
            id: randomUUID(),
            order: 1,
            title: "执行群组收敛结论",
            description: parsedSummary,
            targetFiles: [],
            verificationCommand: "npm test",
            decision: "pending",
          },
        ];
      }

      // A gate is actionable only once its owner, message and delivery are durable.
      updatedRoom = this.store.runInTx(() => {
        let deliverablePlanId: string | undefined;
        let deliverableGateId: string | undefined;
        let nextStatus: TeamRoomRecord["status"] = "converged";

        if (room.deliverableKind === "plan") {
          const now = new Date().toISOString();
          const plan: PlanRecord = {
            id: randomUUID(),
            projectId: room.projectId,
            worktreeId: room.worktreeId,
            version: 1,
            title: parsedTitle,
            prompt: room.topic,
            providerId: moderator.providerId,
            strategyLabel: `Team Room (${room.name})`,
            baseCommit: wt.baseCommit,
            summary: parsedSummary,
            steps: parsedSteps,
            risks: parsedRisks,
            status: "reviewing",
            raceStatus: "idle",
            createdAt: now,
            updatedAt: now,
          };
          this.store.insertPlan(plan);
          deliverablePlanId = plan.id;
        } else if (room.deliverableKind === "decision_gate") {
          const gate: DecisionGateRecord = {
            id: randomUUID(),
            projectId: room.projectId,
            sourceType: "teamwork",
            sourceId: room.id,
            title: `群聊决策 · ${parsedTitle}`,
            question: parsedSummary,
            options: [
              { id: "approve_consensus", label: "采纳方案", recommended: true },
              { id: "request_another_round", label: "退回补充讨论" },
            ],
            evidenceSummary: parsedRisks.join("\n") || undefined,
            status: "needs_you",
            createdAt: new Date().toISOString(),
          };
          this.store.insertDecisionGate(gate);
          deliverableGateId = gate.id;
          nextStatus = "escalated_gate";
        }

        this.store.insertTeamRoomMessage({
          id: randomUUID(),
          roomId: room.id,
          round: roundCounter,
          senderType: "bot",
          senderBotId: moderator.id,
          senderName: `${moderator.name} · 主持人`,
          senderRole: moderator.role,
          mentionedBotIds: [],
          content: `**${parsedTitle}**\n\n${parsedSummary}`,
          createdAt: new Date().toISOString(),
        });

        return this.store.updateTeamRoom(
          room.id,
          {
            status: nextStatus,
            deliverablePlanId,
            deliverableGateId,
            deliverableSummary: `${parsedTitle} — ${parsedSummary}`,
          },
          "team.room.converged"
        );
      });
      this.events.onRoomMessagesUpdated(room.id, this.store.listTeamRoomMessages(room.id));
    } else {
      updatedRoom = this.store.updateTeamRoom(room.id, { status: "idle" });
    }

    return {
      room: updatedRoom,
      messages: this.store.listTeamRoomMessages(room.id),
    };
  }
}
