import type {
  AgentProviderId,
  AgentSessionRecord,
  AgentStreamEvent,
  AppStateSnapshot,
  BotRoleType,
  DecisionGateRecord,
  DomainEventRecord,
  PermissionPolicy,
  PlanDecisionAction,
  PlanDecisionsExport,
  PlanRecord,
  ProjectRecord,
  RoleBotRecord,
  SessionMessageRecord,
  SessionSurfaceMode,
  TeamDeliverableKind,
  TeamReviewPipelineRecord,
  TeamRoomMessageRecord,
  TeamRoomRecord,
  TerminalSessionRecord,
  WorkflowDefinitionRecord,
  WorkflowKind,
  WorkflowNodeDef,
  WorkflowRunRecord,
  WorktreeDiffSnapshot,
  WorktreeRecord,
} from "./domain.js";

// Client -> Server Commands (HTTP POST /api/command or WS frame)
export type FlowCommand =
  | {
      type: "project.import";
      repoPath: string;
      name?: string;
    }
  | {
      type: "project.remove";
      projectId: string;
    }
  | {
      type: "worktree.create";
      projectId: string;
      name: string;
      baseRef?: string;
      parentWorktreeId?: string;
      comment?: string;
    }
  | {
      type: "worktree.remove";
      worktreeId: string;
      force?: boolean;
    }
  | {
      type: "worktree.checkpoint";
      worktreeId: string;
      label?: string;
    }
  | {
      type: "terminal.create";
      worktreeId: string;
      title?: string;
      command?: string;
      cols?: number;
      rows?: number;
      linkedAgentSessionId?: string;
    }
  | {
      type: "terminal.close";
      terminalId: string;
    }
  | {
      type: "session.create";
      worktreeId: string;
      providerId: AgentProviderId;
      title?: string;
      model?: string;
      policy?: PermissionPolicy;
      surface?: SessionSurfaceMode;
    }
  | {
      type: "session.send";
      sessionId: string;
      prompt: string;
    }
  | {
      type: "session.abort";
      sessionId: string;
    }
  | {
      type: "session.switchSurface";
      sessionId: string;
      targetSurface: SessionSurfaceMode;
    }
  | {
      type: "session.syncTranscript";
      sessionId: string;
    }
  | {
      type: "session.delete";
      sessionId: string;
    }
  | {
      type: "plan.arena.generate";
      projectId: string;
      worktreeId: string;
      prompt: string;
      candidates: Array<{
        providerId: AgentProviderId;
        strategyLabel?: string;
        model?: string;
      }>;
    }
  | {
      type: "plan.step.decide";
      planId: string;
      stepId: string;
      decision: PlanDecisionAction;
      reviewerNote?: string;
    }
  | {
      type: "plan.revise";
      planId: string;
      additionalGuidance?: string;
    }
  | {
      type: "plan.synthesize";
      projectId: string;
      worktreeId: string;
      sourcePlanIds: string[];
      title?: string;
    }
  | {
      type: "plan.approve";
      planId: string;
    }
  | {
      type: "plan.race.start";
      planIds: string[];
      verifyCommand?: string;
    }
  | {
      type: "plan.delete";
      planId: string;
    }
  | {
      type: "workflow.save";
      id?: string;
      projectId: string;
      name: string;
      description?: string;
      kind: WorkflowKind;
      nodes?: WorkflowNodeDef[];
      tsSource?: string;
      sourcePlanId?: string;
    }
  | {
      type: "workflow.fromPlan";
      planId: string;
    }
  | {
      type: "workflow.seedTemplates";
      projectId: string;
    }
  | {
      type: "workflow.delete";
      workflowId: string;
    }
  | {
      type: "workflow.run.start";
      workflowId: string;
      worktreeId: string;
      input?: Record<string, unknown>;
    }
  | {
      type: "workflow.run.resume";
      runId: string;
    }
  | {
      type: "workflow.run.cancel";
      runId: string;
    }
  | {
      type: "bot.save";
      id?: string;
      name: string;
      role: BotRoleType;
      providerId: AgentProviderId;
      model?: string;
      policy: PermissionPolicy;
      systemPrompt: string;
      memoryRules?: string[];
    }
  | {
      type: "bot.delete";
      botId: string;
    }
  | {
      type: "team.pipeline.start";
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
    }
  | {
      type: "team.room.create";
      projectId: string;
      worktreeId: string;
      name: string;
      topic: string;
      moderatorBotId: string;
      memberBotIds: string[];
      maxRounds?: number;
      deliverableKind: TeamDeliverableKind;
    }
  | {
      type: "team.room.send";
      roomId: string;
      message: string;
      triggerRounds?: boolean;
    }
  | {
      type: "team.room.delete";
      roomId: string;
    }
  | {
      type: "gate.resolve";
      gateId: string;
      optionId: string;
      note?: string;
    };

export type FlowCommandResultMap = {
  "project.import": { project: ProjectRecord; mainWorktree: WorktreeRecord };
  "project.remove": { removedId: string };
  "worktree.create": { worktree: WorktreeRecord };
  "worktree.remove": { removedId: string };
  "worktree.checkpoint": { checkpointRef: string; commitSha: string };
  "terminal.create": { terminal: TerminalSessionRecord };
  "terminal.close": { closedId: string };
  "session.create": { session: AgentSessionRecord; terminal?: TerminalSessionRecord };
  "session.send": { userMessage: SessionMessageRecord; assistantMessage: SessionMessageRecord };
  "session.abort": { aborted: boolean };
  "session.switchSurface": {
    session: AgentSessionRecord;
    terminal?: TerminalSessionRecord;
    importedCount: number;
    resumeCommand?: string;
  };
  "session.syncTranscript": {
    session: AgentSessionRecord;
    importedCount: number;
    messages: SessionMessageRecord[];
  };
  "session.delete": { deletedId: string };
  "plan.arena.generate": { arenaGroupId: string; plans: PlanRecord[] };
  "plan.step.decide": { plan: PlanRecord };
  "plan.revise": { plan: PlanRecord; previousPlan: PlanRecord };
  "plan.synthesize": { plan: PlanRecord };
  "plan.approve": { plan: PlanRecord; compiledDag: Record<string, unknown> };
  "plan.race.start": { plans: PlanRecord[]; gate?: DecisionGateRecord };
  "plan.delete": { deletedId: string };
  "workflow.save": { workflow: WorkflowDefinitionRecord };
  "workflow.fromPlan": { workflow: WorkflowDefinitionRecord };
  "workflow.seedTemplates": { workflows: WorkflowDefinitionRecord[] };
  "workflow.delete": { deletedId: string };
  "workflow.run.start": { run: WorkflowRunRecord };
  "workflow.run.resume": { run: WorkflowRunRecord };
  "workflow.run.cancel": { run: WorkflowRunRecord };
  "bot.save": { bot: RoleBotRecord };
  "bot.delete": { deletedId: string };
  "team.pipeline.start": { pipeline: TeamReviewPipelineRecord };
  "team.room.create": { room: TeamRoomRecord };
  "team.room.send": { room: TeamRoomRecord; messages: TeamRoomMessageRecord[] };
  "team.room.delete": { deletedId: string };
  "gate.resolve": { gate: DecisionGateRecord };
};

export type PlanExportResponse = {
  ok: true;
  exportData: PlanDecisionsExport;
};

// WebSocket Client -> Server Messages
export type WsClientMessage =
  | { kind: "ping" }
  | { kind: "pty.attach"; terminalId: string; cols?: number; rows?: number }
  | { kind: "pty.input"; terminalId: string; data: string }
  | { kind: "pty.resize"; terminalId: string; cols: number; rows: number };

// WebSocket Server -> Client Messages
export type WsServerMessage =
  | { kind: "pong" }
  | { kind: "state.snapshot"; snapshot: AppStateSnapshot }
  | { kind: "domain.event"; event: DomainEventRecord; snapshot: AppStateSnapshot }
  | { kind: "pty.scrollback"; terminalId: string; data: string }
  | { kind: "pty.output"; terminalId: string; data: string }
  | { kind: "pty.exit"; terminalId: string; exitCode: number }
  | {
      kind: "session.stream";
      sessionId: string;
      messageId: string;
      event: AgentStreamEvent;
    }
  | {
      kind: "session.messages";
      sessionId: string;
      messages: SessionMessageRecord[];
    }
  | {
      kind: "team.room.messages";
      roomId: string;
      messages: TeamRoomMessageRecord[];
    }
  | { kind: "worktree.diff"; diff: WorktreeDiffSnapshot };
