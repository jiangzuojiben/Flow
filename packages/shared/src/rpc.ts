import type {
  AgentProviderId,
  AgentSessionRecord,
  AgentStreamEvent,
  AppStateSnapshot,
  BotRoleType,
  ChatImage,
  DecisionGateRecord,
  DomainEventRecord,
  EpicAutoRunRecord,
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
  TeamTicketRecord,
  TeamHubStatus,
  LocalTempTicketRecord,
  TicketAgentSpec,
  TicketAttachmentInput,
  TicketAttachmentPayload,
  TicketChecklistItem,
  TicketEpicRecord,
  TicketPriority,
  TicketSplitDraftItem,
  TicketSplitProposal,
  TicketStatus,
  TicketUiVerifySlot,
  TerminalSessionRecord,
  WorkflowDefinitionRecord,
  WorkflowKind,
  WorkflowNodeDef,
  WorkflowRunRecord,
  WorkspaceFile,
  WorkspaceMatch,
  GitIndexSnapshot,
  WorktreeDiffSnapshot,
  WorktreeRecord,
} from "./domain.js";
import type { AgentCliRelease, AgentMutation, AgentPermission, AgentSettings } from "./agents.js";

// Client -> Server Commands (HTTP POST /api/command or WS frame)
export type FlowCommand =
  | { type: "agents.update"; change: AgentMutation; confirmFullAccess?: boolean }
  | { type: "agents.refresh" }
  | { type: "agents.checkUpdates"; manual: boolean }
  | { type: "agents.version"; id: AgentProviderId; surface: SessionSurfaceMode; binaryPath: string }
  | { type: "agents.respond"; id: string; optionId: string | null }
  | { type: "agents.answer"; id: string; answers: string[][] }
  | {
      type: "project.import";
      repoPath: string;
      name?: string;
    }
  | {
      type: "project.update";
      projectId: string;
      name?: string;
      memoryRules?: string[];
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
      type: "worktree.branches";
      worktreeId: string;
    }
  | {
      type: "worktree.switchBranch";
      worktreeId: string;
      branch: string;
    }
  | {
      type: "worktree.update";
      worktreeId: string;
      name?: string;
      comment?: string;
    }
  | {
      type: "files.list";
      worktreeId: string;
    }
  | {
      type: "files.search";
      worktreeId: string;
      query: string;
    }
  | {
      type: "files.create";
      worktreeId: string;
      path: string;
    }
  | {
      type: "files.read";
      worktreeId: string;
      path: string;
    }
  | {
      type: "files.save";
      worktreeId: string;
      file: WorkspaceFile;
    }
  | {
      type: "worktree.index";
      worktreeId: string;
    }
  | {
      type: "worktree.stage";
      worktreeId: string;
      revision: string;
      path: string;
      staged: boolean;
    }
  | {
      type: "worktree.commit";
      worktreeId: string;
      revision: string;
      message: string;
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
      effort?: string;
      fast?: boolean;
      botId?: string;
      policy?: AgentPermission;
      surface?: SessionSurfaceMode;
      confirmFullAccess?: boolean;
    }
  | {
      type: "session.update";
      sessionId: string;
      title?: string;
      model?: string;
      effort?: string;
      fast?: boolean;
      policy?: AgentPermission;
      confirmFullAccess?: boolean;
    }
  | {
      type: "session.send";
      sessionId: string;
      prompt: string;
      images?: ChatImage[];
    }
  | {
      type: "session.queue";
      sessionId: string;
      operation:
        | { action: "add"; prompt: string; images?: ChatImage[] }
        | { action: "pause" | "resume" }
        | { action: "up" | "down" | "remove" | "edit"; id: string }
        | { action: "save"; id: string; prompt: string; original: string };
    }
  | {
      type: "messages.search";
      query: string;
    }
  | {
      type: "session.images";
      messageId: string;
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
      expectedVersion?: number;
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
      expectedVersion?: number;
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
      type: "team.hub.pair";
      pairInput: string;
      serverUrl?: string;
      code?: string;
      memberName?: string;
      avatarIndex?: number;
    }
  | { type: "team.hub.disconnect" }
  | {
      type: "ticket.temp.create";
      projectId: string;
      baseWorktreeId?: string;
      title: string;
      summary: string;
      priority?: TicketPriority;
      status?: Exclude<LocalTempTicketRecord["status"], "done">;
      startLocalFix?: boolean;
      providerId?: AgentProviderId;
    }
  | {
      type: "ticket.temp.update";
      projectId: string;
      tempTicketId: string;
      title?: string;
      summary?: string;
      priority?: TicketPriority;
      status?: LocalTempTicketRecord["status"];
    }
  | { type: "ticket.temp.delete"; projectId: string; tempTicketId: string }
  | {
      type: "ticket.temp.spawnFormal";
      projectId: string;
      tempTicketId: string;
      epicId?: string;
      epicTitle?: string;
      title: string;
      priority: TicketPriority;
      useCase: string;
      assignee: string;
      agentSpec?: TicketAgentSpec;
      acceptance: string[];
      verifyCommand?: string;
      uiVerify?: TicketUiVerifySlot;
      attachments?: TicketAttachmentInput[];
    }
  | { type: "ticket.attachment.read"; projectId: string; ticketId: string; attachmentId: string }
  | {
      type: "ticket.split.propose";
      projectId: string;
      worktreeId: string;
      sessionId?: string;
      prompt?: string;
      providerId?: AgentProviderId;
      model?: string;
    }
  | {
      type: "ticket.split.publish";
      projectId: string;
      sourceSessionId?: string;
      epicTitle: string;
      epicSummary: string;
      tickets: TicketSplitDraftItem[];
      autoStartMine?: boolean;
      baseWorktreeId?: string;
    }
  | {
      type: "ticket.create";
      projectId: string;
      epicId?: string;
      epicTitle?: string;
      epicSummary?: string;
      title: string;
      priority: TicketPriority;
      useCase: string;
      assignee?: string;
      agentSpec?: TicketAgentSpec;
      dependsOn?: string[];
      acceptance: string[];
      verifyCommand?: string;
      uiVerify?: TicketUiVerifySlot;
      targetPaths?: string[];
      attachments?: TicketAttachmentInput[];
      autoStartMine?: boolean;
      baseWorktreeId?: string;
    }
  | {
      type: "ticket.epic.autorun";
      projectId: string;
      epicId: string;
      action: "start" | "stop";
      baseWorktreeId?: string;
    }
  | {
      type: "ticket.claim";
      projectId: string;
      ticketId: string;
      baseWorktreeId?: string;
      assignee?: string;
      startChat?: boolean;
      providerId?: AgentProviderId;
      model?: string;
      effort?: string;
      fast?: boolean;
      botId?: string;
    }
  | {
      type: "ticket.update";
      projectId: string;
      ticketId: string;
      title?: string;
      priority?: TicketPriority;
      useCase?: string;
      status?: TicketStatus;
      expectedStatus?: TicketStatus;
      dependsOn?: string[];
      acceptance?: TicketChecklistItem[];
      toggleAcceptance?: { id: string; checked: boolean };
      verifyCommand?: string;
      uiVerify?: TicketUiVerifySlot;
      assignee?: string;
      agentSpec?: TicketAgentSpec | null;
    }
  | { type: "ticket.delete"; projectId: string; ticketId: string }
  | { type: "ticket.sync"; projectId: string }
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
      type: "team.room.stop";
      roomId: string;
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

export interface MessageMatch {
  kind: "room" | "session";
  conversationId: string;
  messageId: string;
  preview: string;
}

export type FlowCommandResultMap = {
  "agents.update": { settings: AgentSettings; agents: AppStateSnapshot["installedAgents"] };
  "agents.refresh": { detected: number };
  "agents.checkUpdates": { releases: AgentCliRelease[] };
  "agents.version": { version: string };
  "agents.respond": { resolved: boolean };
  "agents.answer": { resolved: boolean };
  "project.import": { project: ProjectRecord; mainWorktree: WorktreeRecord };
  "project.update": { project: ProjectRecord };
  "project.remove": { removedId: string };
  "worktree.create": { worktree: WorktreeRecord };
  "worktree.update": { worktree: WorktreeRecord };
  "worktree.branches": { branches: string[]; current: string };
  "worktree.switchBranch": { worktree: WorktreeRecord };
  "files.list": { paths: string[]; truncated: boolean };
  "files.search": { matches: WorkspaceMatch[]; truncated: boolean };
  "files.read": { file: WorkspaceFile };
  "files.create": { file: WorkspaceFile };
  "files.save": { file: WorkspaceFile };
  "worktree.remove": { removedId: string };
  "worktree.index": GitIndexSnapshot;
  "worktree.stage": { path: string; staged: boolean };
  "worktree.commit": { commitSha: string; branch: string };
  "worktree.checkpoint": { checkpointRef: string; commitSha: string };
  "terminal.create": { terminal: TerminalSessionRecord };
  "terminal.close": { closedId: string };
  "session.create": { session: AgentSessionRecord; terminal?: TerminalSessionRecord };
  "session.update": { session: AgentSessionRecord };
  "session.send": { userMessage: SessionMessageRecord; assistantMessage: SessionMessageRecord };
  "session.queue": { prompt?: string };
  "session.images": { images: ChatImage[] };
  "messages.search": { matches: MessageMatch[] };
  "session.abort": { aborted: boolean };
  "session.switchSurface": {
    session: AgentSessionRecord;
    terminal?: TerminalSessionRecord;
    importedCount: number;
    resumeCommand?: string;
    preservedTerminal?: boolean;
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
  "team.hub.pair": { hub: TeamHubStatus };
  "team.hub.disconnect": { hub: TeamHubStatus };
  "ticket.temp.create": { tempTicket: LocalTempTicketRecord; worktree?: WorktreeRecord; session?: AgentSessionRecord };
  "ticket.temp.update": { tempTicket: LocalTempTicketRecord };
  "ticket.temp.delete": { deletedId: string };
  "ticket.temp.spawnFormal": { tempTicket: LocalTempTicketRecord; epic: TicketEpicRecord; formalTicket: TeamTicketRecord };
  "ticket.attachment.read": { attachment: TicketAttachmentPayload };
  "ticket.split.propose": { proposal: TicketSplitProposal };
  "ticket.split.publish": { epic: TicketEpicRecord; tickets: TeamTicketRecord[]; autoRun?: EpicAutoRunRecord };
  "ticket.create": { epic: TicketEpicRecord; ticket: TeamTicketRecord; autoRun?: EpicAutoRunRecord };
  "ticket.epic.autorun": { autoRun?: EpicAutoRunRecord };
  "ticket.claim": { ticket: TeamTicketRecord; worktree?: WorktreeRecord; session?: AgentSessionRecord };
  "ticket.update": { ticket: TeamTicketRecord };
  "ticket.delete": { deletedId: string };
  "ticket.sync": { syncedEpics: number; syncedTickets: number; remoteSynced: boolean; note: string };
  "team.pipeline.start": { pipeline: TeamReviewPipelineRecord };
  "team.room.create": { room: TeamRoomRecord };
  "team.room.send": { room: TeamRoomRecord; messages: TeamRoomMessageRecord[] };
  "team.room.stop": { stopped: boolean };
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
  | { kind: "pty.detach"; terminalId: string }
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
