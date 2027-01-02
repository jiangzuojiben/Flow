import type {
  AgentProviderId,
  AgentQuota,
  AgentSessionRecord,
  AgentStreamEvent,
  AppStateSnapshot,
  BotRoleType,
  ChatImage,
  DecisionGateRecord,
  DomainEventRecord,
  EpicAutoRunRecord,
  EpicDeliveryState,
  EpicGitPushStrategy,
  EpicGitStatusSnapshot,
  EpicLandPolicy,
  EpicPullRequestRecord,
  MainPreviewRecord,
  MergeTrainEntry,
  PermissionPolicy,
  PlanDecisionAction,
  PlanDecisionsExport,
  PlanRecord,
  ProjectGitDeliveryPolicy,
  ProjectRecord,
  RoleBotRecord,
  SendNow,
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
  TicketAttachmentMeta,
  TicketAttachmentPayload,
  TicketChecklistItem,
  TicketCommentKind,
  TicketCommentRecord,
  TicketEpicRecord,
  TicketGitDeliveryRecord,
  TicketGitStatusSnapshot,
  TicketKind,
  TicketPriority,
  TicketSplitDraftItem,
  TicketSplitProposal,
  TicketStatus,
  TicketUiVerifySlot,
  TicketVerificationRecord,
  TerminalSessionRecord,
  UiReviewArtifactCandidate,
  UiReviewCaptureSource,
  UiReviewDecision,
  UiReviewFrameImage,
  UiReviewFrameInput,
  UiReviewFramePatch,
  UiReviewItemRecord,
  UiReviewKind,
  WorkflowDefinitionRecord,
  WorkflowKind,
  WorkflowNodeDef,
  WorkflowRunRecord,
  WorkspaceFile,
  WorkspaceMatch,
  WorkspaceStage,
  GitIndexSnapshot,
  WorktreeDiffSnapshot,
  WorktreeRecord,
} from "./domain.js";
import type {
  AgentApproval,
  AgentCliRelease,
  AgentMutation,
  AgentPermission,
  AgentSettings,
  NetworkProxySettings,
  NetworkProxySummary,
  ProxyTestResult,
} from "./agents.js";
import type { TerminalShellId, TerminalShellOption } from "./terminalShells.js";
import type { ReviewNote, ReviewOperation, ReviewRef } from "./reviewNotes.js";
import type { GitComparison, GitHistoryDiff, GitHistoryPage } from "./gitHistory.js";
import type { DispatchControl, DispatchPlan, DispatchSummary, TaskDispatch } from "./taskDispatch.js";
import type { IntegrationCommand, IntegrationResults } from "./integration.js";
import type { DeliveryCommand, DeliveryResults } from "./delivery.js";
import type { PluginCommand, PluginConsent, PluginResults } from "./plugins.js";
import type { GraphCommand, GraphResults } from "./workflow/commands.js";
import type { WorkflowGraph, WorkflowPlanRequest } from "./workflow/types.js";
import type { FlowConfigFile, ProjectConfig, WorktreeSetup } from "./projectSpace.js";

export type FlowPreviewFile = Pick<FlowConfigFile, "relativePath" | "contentHash"> & {
  executable: boolean;
  executionReasons: ("defaultVerifyCommand" | "visualVerifyCommand" | "worktreeSetup" | "dag" | "ts")[];
  status: "new" | "changed" | "unchanged";
  trusted: boolean;
  writeBackAllowed: boolean;
} & (
  | { kind: "project"; config: ProjectConfig }
  | { kind: "bot"; bot: Pick<RoleBotRecord,
      "name" | "role" | "providerId" | "model" | "effort" | "policy" | "systemPrompt" | "memoryRules"> }
  | { kind: "workflow"; workflow:
      | ({ kind: "json_dag" } & Pick<WorkflowDefinitionRecord, "name" | "description" | "version" | "nodes">)
      | { kind: "graph_v2"; name: string; description: string; version: number; graph: WorkflowGraph }
      | { kind: "ts_code"; tsSource: string } }
);

export interface ProjectFlowPreview {
  projectId: string;
  scanId: string;
  files: FlowPreviewFile[];
  skipped: string[];
  truncated: boolean;
}

export interface ProjectFlowSelection {
  relativePath: string;
  contentHash: string;
  /** Authorizes executable settings only for this revision. Never grants write-back. */
  allowExecution?: boolean;
}

export interface WorkspaceSearchOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  useRegex?: boolean;
  includePattern?: string;
  excludePattern?: string;
  /** Return each occurrence with editor coordinates. Older callers get one preview per line. */
  includePositions?: boolean;
  /** Resume a positional search at the first unreturned occurrence. */
  cursor?: string;
  /** Literal directory selected in the explorer (may contain glob punctuation). */
  includeDirectory?: string;
}

export interface SystemPreflightResult {
  nodeVersion: string;
  platform: string;
  gitAvailable: boolean;
  gitVersion?: string;
  dataDir: string;
  port: number;
  installedAgentCount: number;
  shells: TerminalShellOption[];
}

export type CliReturnWarning =
  | { reason: "other"; token: string }
  | { reason: "unknown"; token?: never };

export type SideQuestionScope = "excerpt" | "history";
export type SideQuestionTurn = { question: string; answer: string; scope?: SideQuestionScope };
export type SideQuestionContext = {
  sessionId: string;
  messageId: string;
  excerpt: string;
  /** Omitted by older clients. Never opt into the parent transcript implicitly. */
  scope?: SideQuestionScope;
  source?: { projectId: string; worktreeId: string; revision: string };
  providerId: AgentProviderId;
  model?: string;
  history: SideQuestionTurn[];
};
export type SideQuestionFrame = { delta: string } | { result: { answer: string } } | { error: string };

/** Fixed desktop actions only. Never forward arbitrary JavaScript to a renderer or guest. */
export type DesktopRequest =
  | { action: "activate" }
  | { action: "session"; sessionId: string }
  | { action: "terminal"; terminalId: string; beside?: string; direction?: "vertical" | "horizontal" }
  | { action: "file"; path: string; line?: number; column?: number; focus?: boolean }
  | { action: "files.changed"; mode: "edit" | "diff" | "both"; path?: string; focus?: boolean; limit?: number }
  | { action: "browser.open"; url: string }
  | { action: "browser.list" }
  | { action: "browser.back" | "browser.forward" | "browser.reload" | "browser.close" | "browser.screenshot" | "browser.switch"; tabId: string };

/** The server, not the caller, supplies paths from this checkout's Git index. */
export type DesktopNavigation = Exclude<DesktopRequest, { action: "files.changed" }> |
  (Extract<DesktopRequest, { action: "files.changed" }> & {
    files: { path: string; deleted: boolean }[]; total: number;
  });

export interface DesktopResult {
  worktreeId: string;
  tabId?: string;
  navigated?: boolean;
  tabs?: Array<{ id: string; title?: string; url?: string; active: boolean; ready: boolean }>;
  opened?: string[];
  total?: number;
  png?: string;
}

export interface StagedAttachmentInput {
  name: string;
  mime?: string;
  base64: string;
}

export interface StagedAttachmentRecord {
  name: string;
  /** Path relative to the session scratch directory (forward slashes). */
  relativePath: string;
  /** Absolute path on disk inside the session scratch directory for Agent tool access. */
  path: string;
  mime?: string;
  sizeBytes: number;
}

export interface SessionVisualArtifact {
  file: string;
  html: string;
  sizeBytes: number;
  updatedAt?: string;
}

export interface SessionReceipt {
  sessionId: string;
  /** Client nonce for recovering a lost response without sending again. */
  token: string;
  requestId: string;
  queuedId?: string;
  userMessageId?: string;
  replyId?: string;
  delivery: "queued" | "paused" | "sent" | "removed" | "unconfirmed" | "replaced";
}

// Client -> Server Commands (HTTP POST /api/command or WS frame)
export type FlowCommand =
  | { type: "project.composition.save"; project: import("./domain.js").FlowProject }
  | { type: "project.composition.remove"; id: string; revision: number }
  | { type: "desktop.request"; worktreeId: string; request: DesktopRequest }
  | IntegrationCommand
  | DeliveryCommand
  | PluginCommand
  | GraphCommand
  | { type: "team.tasks.start"; plan: DispatchPlan }
  | { type: "team.tasks.control"; command: DispatchControl }
  | { type: "team.tasks.get"; runId: string }
  | { type: "team.tasks.history"; projectId: string }
  | ({ type: "session.sideQuestion"; question: string } & SideQuestionContext)
  | ({ type: "session.promoteSideQuestion" } & SideQuestionContext)
  | { type: "system.preflight" }
  | { type: "system.events"; since?: number; limit?: number }
  | { type: "system.memory" }
  | { type: "network.proxy.get" }
  | { type: "network.proxy.update"; settings: Partial<NetworkProxySettings> }
  | { type: "network.proxy.test"; settings?: Partial<NetworkProxySettings>; targetUrl?: string }
  | { type: "review.notes"; worktreeId: string; operation: ReviewOperation }
  | { type: "agents.update"; change: AgentMutation; confirmFullAccess?: boolean }
  | { type: "agents.refresh" }
  | { type: "agents.refreshQuotas"; manual?: boolean }
  | { type: "agents.probeModels"; id: AgentProviderId; binaryPath: string }
  | { type: "agents.discover"; worktreeId: string; providerId: AgentProviderId; sessionId?: string }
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
      defaultVerifyCommand?: string | null;
      visualVerifyCommand?: string | null;
      worktreeSetup?: WorktreeSetup | null;
      shareConfig?: boolean;
      confirmDeleteMirror?: boolean;
      gitDeliveryPolicy?: ProjectGitDeliveryPolicy | null;
    }
  | { type: "project.flow.scan"; projectId: string }
  | { type: "project.flow.apply"; projectId: string; scanId: string; selections: ProjectFlowSelection[] }
  | {
      type: "project.remove";
      projectId: string;
    }
  | {
      type: "worktree.create";
      projectId: string;
      stage?: WorkspaceStage;
      name: string;
      baseRef?: string;
      parentWorktreeId?: string;
      parentHead?: string;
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
      sharedProjectRevisions?: number[];
      worktreeId: string;
      branch: string;
    }
  | {
      type: "worktree.update";
      worktreeId: string;
      stage?: WorkspaceStage;
      expectedStage?: WorkspaceStage;
      name?: string;
      comment?: string;
    }
  | {
      type: "files.list";
      worktreeId: string;
      includeDirectories?: boolean;
      indexed?: boolean;
      refresh?: boolean;
    }
  | {
      type: "files.symbols";
      worktreeId: string;
      query: string;
    }
  | {
      type: "files.find";
      worktreeId: string;
      query: string;
      recent?: string[];
      markdown?: boolean;
      mention?: boolean;
    }
  | ({
      type: "files.search";
      worktreeId: string;
      query: string;
      refresh?: boolean;
    } & WorkspaceSearchOptions)
  | {
      type: "files.create";
      worktreeId: string;
      path: string;
      createParents?: boolean;
    }
  | {
      type: "files.mkdir";
      worktreeId: string;
      path: string;
    }
  | {
      type: "files.rename";
      worktreeId: string;
      path: string;
      name: string;
      directory: boolean;
    }
  | {
      type: "files.read";
      worktreeId: string;
      path: string;
    }
  | {
      type: "files.checkOpen";
      worktreeId: string;
      path: string;
    }
  | {
      type: "files.check";
      worktreeId: string;
      path: string;
      version: string;
    }
  | {
      type: "files.save";
      worktreeId: string;
      file: WorkspaceFile;
    }
  | {
      type: "worktree.history";
      worktreeId: string;
      offset?: number;
      headCommit?: string;
    }
  | {
      type: "worktree.historyDiff";
      worktreeId: string;
      scope: GitComparison;
    }
  | {
      type: "worktree.historyPatch";
      worktreeId: string;
      scope: GitComparison;
      baseCommit: string | null;
      headCommit: string;
      path: string;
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
  | { type: "terminal.shells" }
  | { type: "terminal.prefill"; terminalId: string; worktreeId: string; projectId: string; createdAt: string; text: string }
  | { type: "terminal.resources" }
  | { type: "usage.history"; projectId?: string; from: string; to: string }
  | { type: "terminal.read"; terminalId: string; cursor?: number; limit?: number }
  | { type: "terminal.send"; terminalId: string; text: string; enter?: boolean }
  | { type: "terminal.rename"; terminalId: string; title: string }
  | { type: "terminal.resize"; terminalId: string; cols: number; rows: number }
  | { type: "session.turn"; messageId: string }
  | { type: "session.submit"; sessionId: string; token: string; prompt: string; images?: ChatImage[];
      nativeQuestions?: boolean; sampleSuggestion?: boolean }
  | { type: "session.receipt"; requestId: string; sessionId?: string; prompt?: string; images?: ChatImage[] }
  | {
      type: "worktree.preview.start";
      worktreeId: string;
      force?: boolean;
    }
  | {
      type: "worktree.preview.refresh";
      projectId: string;
      force?: boolean;
    }
  | {
      type: "worktree.preview.stop";
      projectId: string;
      force?: boolean;
    }
  | {
      type: "terminal.create";
      worktreeId: string;
      /** Workspace-relative directory for a new ordinary shell only. */
      cwd?: string;
      title?: string;
      shell?: TerminalShellId;
      command?: string;
      cols?: number;
      rows?: number;
      linkedAgentSessionId?: string;
    }
  | {
      type: "terminal.close";
      terminalId: string;
    }
  | { type: "services.list"; fresh?: boolean }
  | {
      type: "session.create";
      worktreeId: string;
      providerId: AgentProviderId;
      /** Optional first prompt for an interactive CLI. Never a shell command. */
      initialPrompt?: string;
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
      type: "session.fork";
      sessionId: string;
      messageId: string;
      requestId: string;
      /** One-use acknowledgement of a previous, possibly orphaned native copy. */
      retryToken?: string;
      /** Explicit consent to start a separate chat seeded with the visible text. */
      historyOnly?: true;
    }
  | { type: "session.rewind.preview"; sessionId: string; messageId: string }
  | {
      type: "session.rewind";
      sessionId: string;
      messageId: string;
      requestId: string;
      revision: string;
      restoreFiles: boolean;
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
      /** The sender can handle a native question while the turn is running. */
      nativeQuestions?: boolean;
      sampleSuggestion?: boolean;
      images?: ChatImage[];
      reviewRefs?: ReviewRef[];
    }
  | {
      type: "session.queue";
      sessionId: string;
      operation:
        | { action: "add"; prompt: string; images?: ChatImage[]; reviewRefs?: ReviewRef[]; requestId?: string; sendNow?: SendNow }
        | { action: "sendNow"; id: string; revision: number; sendNow: SendNow }
        | { action: "requeue"; id: string; revision: number; confirmed: true }
        | { action: "pause" | "resume" }
        | { action: "up" | "down" | "remove"; id: string }
        | { action: "view"; id: string; revision?: number }
        | { action: "edit"; id: string; revision?: number; connectionId?: string }
        | { action: "cancel"; id: string; editToken: string; resume?: true }
        | { action: "save"; id: string; prompt: string; original: string; revision?: number; editToken?: string; resume?: true };
    }
  | {
      type: "messages.search";
      query: string;
      projectId?: string;
      worktreeId?: string;
      cursor?: MessageCursor;
    }
  | {
      type: "session.images";
      messageId: string;
    }
  | {
      type: "session.attachments.stage";
      sessionId: string;
      files: StagedAttachmentInput[];
    }
  | {
      type: "session.visual.read";
      sessionId: string;
      file: string;
    }
  | {
      type: "session.abort";
      sessionId: string;
      turnId?: string;
    }
  | {
      type: "session.switchSurface";
      sessionId: string;
      targetSurface: SessionSurfaceMode;
      sourceTerminalId?: string;
      confirmTerminalClose?: string;
    }
  | {
      type: "session.cancelTerminalClose";
      sessionId: string;
      terminalId: string;
      token: string;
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
      graph?: WorkflowGraph;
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
      plan?: WorkflowPlanRequest;
      digest?: string;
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
      projectIds?: string[];
      shareState?: RoleBotRecord["shareState"];
      confirmDeleteMirror?: boolean;
      name: string;
      role: BotRoleType;
      providerId: AgentProviderId;
      model?: string;
      effort?: string;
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
      type: "uiReview.create";
      projectId: string;
      ticketId?: string;
      kind?: UiReviewKind;
      title: string;
      description?: string;
      before?: ChatImage;
      after?: ChatImage;
      beforeLabel?: string;
      afterLabel?: string;
      beforeSourcePath?: string;
      afterSourcePath?: string;
      frames?: UiReviewFrameInput[];
    }
  | {
      type: "uiReview.update";
      projectId: string;
      itemId: string;
      /** Omit to keep the link, pass null to detach. */
      ticketId?: string | null;
      title?: string;
      description?: string;
      before?: ChatImage;
      after?: ChatImage;
      /** Replace all frames in a gallery item. */
      frames?: UiReviewFrameInput[];
      /** Append frames to a gallery item. */
      addFrames?: UiReviewFrameInput[];
      /** Update individual frame metadata or replace its image. */
      updateFrames?: UiReviewFramePatch[];
      /** Remove specific frames from a gallery item by frameId. */
      removeFrameIds?: string[];
      /** Reorder remaining gallery frames by exact permutation of frame IDs. */
      frameOrder?: string[];
    }
  | { type: "uiReview.delete"; projectId: string; itemId: string }
  | { type: "uiReview.decide"; projectId: string; itemId: string; decision: UiReviewDecision; note?: string }
  | {
      type: "uiReview.image.read";
      projectId: string;
      itemId: string;
      /** Must match the item's current ticket when linked. */
      ticketId?: string;
      /** Single image/frame ID (returns `{ image }`). */
      imageId?: string;
      /** Multiple frame IDs, or omit both imageId and imageIds to read all frames (returns `{ image, images }`). */
      imageIds?: string[];
    }
  | {
      type: "uiReview.artifacts.scan";
      projectId: string;
      worktreeId?: string;
      ticketId?: string;
      sessionId?: string;
      limit?: number;
      /** When true, scan all workspace images (including unchanged static assets) instead of only ticket artifacts. */
      includeAllWorkspace?: boolean;
    }
  | {
      type: "uiReview.artifact.read";
      projectId: string;
      worktreeId?: string;
      source: UiReviewCaptureSource;
    }
  | {
      type: "uiReview.capture";
      projectId: string;
      worktreeId?: string;
      ticketId?: string;
      /** When set, append captured frames to this existing gallery item; otherwise create a new item. */
      itemId?: string;
      kind?: UiReviewKind;
      title?: string;
      description?: string;
      sources: UiReviewCaptureSource[];
    }
  | {
      type: "uiReview.visualVerify.run";
      projectId: string;
      ticketId: string;
      worktreeId?: string;
      /** Optional explicit command override; defaults to project.visualVerifyCommand. */
      command?: string;
      /** Optional page routes/paths injected via FLOW_VISUAL_ROUTES (comma-separated). */
      routes?: string[];
      /** Optional timeout in milliseconds (default 180000). */
      timeoutMs?: number;
    }
  /** Replace only the built-in examples in this project. */
  | { type: "uiReview.seedDemo"; projectId: string }
  | {
      type: "ticket.temp.create";
      projectId: string;
      baseWorktreeId?: string;
      title: string;
      summary: string;
      kind?: TicketKind;
      priority?: TicketPriority;
      status?: Exclude<LocalTempTicketRecord["status"], "done">;
      startLocalFix?: boolean;
      providerId?: AgentProviderId;
      attachments?: TicketAttachmentInput[];
    }
  | {
      type: "ticket.temp.update";
      projectId: string;
      tempTicketId: string;
      title?: string;
      summary?: string;
      kind?: TicketKind;
      priority?: TicketPriority;
      status?: LocalTempTicketRecord["status"];
      addAttachments?: TicketAttachmentInput[];
      removeAttachmentIds?: string[];
    }
  | { type: "ticket.temp.delete"; projectId: string; tempTicketId: string }
  | {
      type: "ticket.temp.pushBranch";
      projectId: string;
      tempTicketId: string;
      remote?: string;
      targetBranch?: string;
      autoCommit?: boolean;
      commitMessage?: string;
    }
  | {
      type: "ticket.temp.cleanup";
      projectId: string;
      tempTicketId: string;
      force?: boolean;
    }
  | {
      type: "ticket.temp.spawnFormal";
      projectId: string;
      tempTicketId: string;
      epicId?: string;
      epicTitle?: string;
      title: string;
      kind?: TicketKind;
      branchSlug?: string;
      priority: TicketPriority;
      useCase: string;
      description?: string;
      tags?: string[];
      assignee: string;
      reporter?: string;
      reviewer?: string;
      agentSpec?: TicketAgentSpec;
      acceptance: string[];
      verifyCommand?: string;
      uiVerify?: TicketUiVerifySlot;
      attachments?: TicketAttachmentInput[];
      /** Optional subset of Demo attachment IDs to inherit; omit to inherit all. */
      inheritAttachmentIds?: string[];
    }
  | { type: "ticket.attachment.read"; projectId: string; ticketId: string; attachmentId: string }
  | {
      type: "ticket.attachment.add";
      projectId: string;
      ticketId: string;
      attachments: TicketAttachmentInput[];
    }
  | {
      type: "ticket.attachment.delete";
      projectId: string;
      ticketId: string;
      attachmentId: string;
    }
  | {
      type: "ticket.comment.add";
      projectId: string;
      ticketId: string;
      body: string;
      kind?: TicketCommentKind;
      author?: string;
    }
  | {
      type: "ticket.split.propose";
      projectId: string;
      worktreeId: string;
      sessionId?: string;
      /** A confirmed preview. Refuse stale history or a different recipient. */
      context?: { scope: import("./ticketSplit.js").TicketSplitScope; text: string };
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
      branchSlug?: string;
      tickets: TicketSplitDraftItem[];
    }
  | {
      type: "ticket.create";
      projectId: string;
      epicId?: string;
      epicTitle?: string;
      epicSummary?: string;
      title: string;
      kind?: TicketKind;
      branchSlug?: string;
      priority: TicketPriority;
      useCase: string;
      description?: string;
      tags?: string[];
      assignee?: string;
      reporter?: string;
      reviewer?: string;
      agentSpec?: TicketAgentSpec;
      dependsOn?: string[];
      acceptance: string[];
      verifyCommand?: string;
      uiVerify?: TicketUiVerifySlot;
      targetPaths?: string[];
      attachments?: TicketAttachmentInput[];
    }
  | {
      type: "ticket.epic.update";
      projectId: string;
      epicId: string;
      title?: string;
      summary?: string;
    }
  | {
      type: "ticket.epic.delete";
      projectId: string;
      epicId: string;
      cascade?: boolean;
    }
  | {
      type: "ticket.batch.update";
      projectId: string;
      ticketIds: string[];
      status?: TicketStatus;
      priority?: TicketPriority;
      kind?: TicketKind;
      assignee?: string;
      reviewer?: string;
      addTags?: string[];
      removeTags?: string[];
    }
  | {
      type: "ticket.batch.delete";
      projectId: string;
      ticketIds: string[];
    }
  | {
      type: "ticket.epic.delivery.inspect";
      projectId: string;
      epicId: string;
    }
  | {
      type: "ticket.epic.land";
      projectId: string;
      epicId: string;
      mode?: EpicLandPolicy["mode"];
      cleanupWorktree?: boolean;
      autoResolveConflicts?: boolean;
    }
  | {
      type: "ticket.epic.train.list";
      projectId?: string;
    }
  | {
      type: "ticket.epic.cleanup";
      projectId: string;
      epicId: string;
      forceRemoteMerged?: boolean;
    }
  | {
      type: "ticket.epic.policy.set";
      projectId: string;
      epicId: string;
      policy: Partial<Omit<EpicLandPolicy, "mode">> & { mode?: EpicLandPolicy["mode"] | "auto_merge" };
    }
  | {
      type: "ticket.epic.git.status";
      projectId: string;
      epicId: string;
      remote?: string;
      targetBranch?: string;
    }
  | {
      type: "ticket.epic.git.push";
      projectId: string;
      epicId: string;
      revision?: string;
      remote?: string;
      targetBranch?: string;
      createPr?: boolean;
      prTitle?: string;
      prBody?: string;
      prDraft?: boolean;
    }
  | {
      type: "ticket.epic.autorun";
      projectId: string;
      epicId: string;
      action: "start" | "stop";
      baseWorktreeId?: string;
      checkpointDirty?: boolean;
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
      type: "ticket.claim.batch";
      projectId: string;
      ticketIds: string[];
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
      kind?: TicketKind;
      branchSlug?: string;
      priority?: TicketPriority;
      useCase?: string;
      description?: string;
      tags?: string[];
      status?: TicketStatus;
      expectedStatus?: TicketStatus;
      dependsOn?: string[];
      acceptance?: TicketChecklistItem[];
      toggleAcceptance?: { id: string; checked: boolean };
      verifyCommand?: string;
      uiVerify?: TicketUiVerifySlot;
      assignee?: string;
      reporter?: string;
      reviewer?: string;
      agentSpec?: TicketAgentSpec | null;
    }
  | { type: "ticket.delete"; projectId: string; ticketId: string }
  | { type: "ticket.sync"; projectId: string }
  | {
      type: "ticket.git.status";
      projectId: string;
      ticketId: string;
      worktreeId?: string;
      remote?: string;
      targetBranch?: string;
    }
  | {
      type: "ticket.git.push";
      projectId: string;
      ticketId: string;
      worktreeId?: string;
      revision: string;
      remote?: string;
      targetBranch?: string;
      commitMessage?: string;
      commitUncommitted?: boolean;
    }
  | {
      type: "ticket.verify.run";
      projectId: string;
      ticketId: string;
      worktreeId?: string;
      command?: string;
      timeoutMs?: number;
      action?: "run" | "cancel";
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
      quote?: { messageId: string; text: string };
      quotes?: { messageId: string; text: string }[];
      triggerRounds?: boolean;
      /** Stop after the next round, even when no member was mentioned. */
      singleRound?: boolean;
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

export interface MessageCursor {
  createdAt: string;
  messageId: string;
  kind: "room" | "session";
}

export interface MessageMatch {
  kind: "room" | "session";
  conversationId: string;
  messageId: string;
  preview: string;
}

// Descriptions are plain display text. Only the composer defines Flow actions.
export interface ComposerEntry {
  kind: "command" | "skill";
  token: string;
  source: string;
  description?: string;
}

export interface ComposerCatalog {
  entries: ComposerEntry[];
  partial: boolean;
}

export interface LocalService {
  worktreeId: string;
  terminalId: string;
  pid: number;
  host: "127.0.0.1" | "[::1]";
  port: number;
}

export interface LocalServiceScan {
  services: LocalService[];
  unassignedPorts: number;
}

export type MainPreviewStartResult =
  | { status: "started"; preview: MainPreviewRecord }
  | { status: "dirty"; dirtyFiles: string[]; message: string; preview?: MainPreviewRecord };

export type MainPreviewRefreshResult =
  | { status: "refreshed"; preview: MainPreviewRecord }
  | { status: "dirty"; dirtyFiles: string[]; message: string; preview: MainPreviewRecord };

export type MainPreviewStopResult =
  | { status: "stopped"; projectId: string; restoredBranch?: string; restoredHead: string }
  | { status: "dirty"; dirtyFiles: string[]; message: string; preview: MainPreviewRecord };

export interface VisualVerifyRunResult {
  projectId: string;
  ticketId: string;
  worktreeId: string;
  command: string;
  visualDir: string;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  truncated?: boolean;
  createdItems: UiReviewItemRecord[];
  updatedItems: UiReviewItemRecord[];
  capturedCount: number;
  skippedCount: number;
}

export type FlowCommandResultMap = IntegrationResults & DeliveryResults & PluginResults & GraphResults & {
  "desktop.request": DesktopResult;
  "team.tasks.start": { run: TaskDispatch };
  "team.tasks.control": { run: TaskDispatch };
  "team.tasks.get": { run: TaskDispatch };
  "team.tasks.history": { runs: DispatchSummary[] };
  "review.notes": { notes: ReviewNote[] };
  "agents.update": { settings: AgentSettings; agents: AppStateSnapshot["installedAgents"] };
  "agents.refresh": { detected: number };
  "agents.refreshQuotas": { quotas: AgentQuota[] };
  "agents.probeModels": { found: boolean };
  "agents.discover": ComposerCatalog;
  "agents.checkUpdates": { releases: AgentCliRelease[] };
  "agents.version": { version: string };
  "agents.respond": { resolved: boolean };
  "agents.answer": { resolved: boolean };
  "project.composition.save": { project: import("./domain.js").FlowProject };
  "project.composition.remove": { id: string };
  "project.import": { project: ProjectRecord; mainWorktree: WorktreeRecord; preview: ProjectFlowPreview };
  "project.flow.scan": { preview: ProjectFlowPreview };
  "project.flow.apply": { project: ProjectRecord; applied: string[]; skippedExecution: string[] };
  "project.update": { project: ProjectRecord; warning?: string };
  "project.remove": { removedId: string };
  "worktree.create": { worktree: WorktreeRecord };
  "worktree.update": { worktree: WorktreeRecord };
  "worktree.branches": { branches: string[]; current: string };
  "worktree.switchBranch": { worktree: WorktreeRecord };
  "files.list": { paths: string[]; directories?: string[]; truncated: boolean };
  "files.symbols": { matches: { name: string; kind: string; path: string; line: number; column: number }[]; truncated: boolean };
  "files.find": { paths: string[]; truncated: boolean };
  "files.search": {
    matches: WorkspaceMatch[]; truncated: boolean;
    nextCursor?: string; reason?: "limit" | "timeout" | "listing"; listingTruncated?: boolean;
  };
  "files.read": { file: WorkspaceFile };
  "files.checkOpen": { readable: true };
  "files.check": { file: WorkspaceFile | null };
  "files.create": { file: WorkspaceFile };
  "files.mkdir": { path: string };
  "files.rename": { from: string; path: string; directory: boolean };
  "files.save": { file: WorkspaceFile };
  "worktree.remove": { removedId: string };
  "worktree.history": GitHistoryPage;
  "worktree.historyDiff": GitHistoryDiff;
  "worktree.historyPatch": { patch: string; truncated: boolean };
  "worktree.index": GitIndexSnapshot;
  "worktree.stage": { path: string; staged: boolean };
  "worktree.commit": { commitSha: string; branch: string };
  "worktree.checkpoint": { checkpointRef: string; commitSha: string };
  "worktree.preview.start": MainPreviewStartResult;
  "worktree.preview.refresh": MainPreviewRefreshResult;
  "worktree.preview.stop": MainPreviewStopResult;
  "terminal.shells": { shells: TerminalShellOption[] };
  "terminal.prefill": { accepted: true };
  "terminal.resources": { terminals: { id: string; createdAt: string; lastActivityAt?: number; rssBytes?: number }[] };
  "usage.history": { rows: {
    date: string; projectId: string; worktreeId: string; sessionId: string;
    turns: number; characters: number; durationMs: number | null; timedTurns: number;
  }[] };
  "terminal.read": {
    terminal: TerminalSessionRecord; data: string; oldestCursor: number; nextCursor: number;
    latestCursor: number; limited: boolean; lastOutputAt: number; lastInputAt?: number;
  };
  "terminal.send": { accepted: boolean; terminalId: string; cursor: number };
  "terminal.rename": { terminal: TerminalSessionRecord };
  "terminal.resize": { terminal: TerminalSessionRecord };
  "session.turn": { message: SessionMessageRecord; approvals: AgentApproval[] };
  "session.submit": SessionReceipt;
  "session.receipt": { receipt?: SessionReceipt; approvals: AgentApproval[] };
  "system.preflight": SystemPreflightResult;
  "system.events": { events: DomainEventRecord[]; more: boolean; nextSince: number };
  "system.memory": {
    server: { pid: number; rss: number; heapTotal: number; heapUsed: number; external: number; arrayBuffers: number };
    terminals: { id: string; pid?: number; status: string; scrollbackBytes: number }[];
  };
  "network.proxy.get": { proxy: NetworkProxySummary };
  "network.proxy.update": { proxy: NetworkProxySummary };
  "network.proxy.test": ProxyTestResult;
  "terminal.create": { terminal: TerminalSessionRecord };
  "terminal.close": { closedId: string };
  "services.list": LocalServiceScan;
  "session.create": { session: AgentSessionRecord; terminal?: TerminalSessionRecord; warning?: string };
  "session.sideQuestion": { answer: string };
  "session.promoteSideQuestion": { session: AgentSessionRecord };
  "session.fork": { session: AgentSessionRecord };
  "session.rewind.preview": {
    revision: string;
    context: "fresh" | "native" | "history";
    files: string[];
    conflict?: string;
  };
  "session.rewind": { session: AgentSessionRecord; restoredFiles: number };
  "session.update": { session: AgentSessionRecord };
  "session.send": { userMessage: SessionMessageRecord; assistantMessage: SessionMessageRecord };
  "session.queue": {
    prompt?: string; queuedId?: string; requestId?: string; userMessageId?: string;
    revision?: number; imageCount?: number; editToken?: string;
    deliveryError?: string; duplicate?: boolean;
  };
  "session.images": { images: ChatImage[] };
  "session.attachments.stage": { scratchDir: string; files: StagedAttachmentRecord[] };
  "session.visual.read": SessionVisualArtifact;
  "messages.search": { matches: MessageMatch[]; nextCursor?: MessageCursor };
  "session.abort": { aborted: boolean };
  "session.switchSurface": {
    session: AgentSessionRecord;
    terminal?: TerminalSessionRecord;
    importedCount: number;
    resumeCommand?: string;
    preservedTerminal?: boolean;
    terminalWarning?: CliReturnWarning;
    detachedTerminal?: boolean;
  };
  "session.cancelTerminalClose": { cancelled: boolean };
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
  "bot.save": { bot: RoleBotRecord; warning?: string };
  "bot.delete": { deletedId: string };
  "team.hub.pair": { hub: TeamHubStatus };
  "team.hub.disconnect": { hub: TeamHubStatus };
  "uiReview.create": { item: UiReviewItemRecord };
  "uiReview.update": { item: UiReviewItemRecord };
  "uiReview.delete": { deletedId: string };
  "uiReview.decide": { item: UiReviewItemRecord };
  "uiReview.image.read": { image: ChatImage; images?: UiReviewFrameImage[] };
  "uiReview.artifacts.scan": { worktreeId: string; artifacts: UiReviewArtifactCandidate[]; truncated: boolean };
  "uiReview.artifact.read": { image: ChatImage; sourcePath: string };
  "uiReview.capture": { item: UiReviewItemRecord; capturedCount: number };
  "uiReview.visualVerify.run": VisualVerifyRunResult;
  "uiReview.seedDemo": { items: UiReviewItemRecord[] };
  "ticket.temp.create": { tempTicket: LocalTempTicketRecord; worktree?: WorktreeRecord; session?: AgentSessionRecord };
  "ticket.temp.update": { tempTicket: LocalTempTicketRecord };
  "ticket.temp.delete": { deletedId: string };
  "ticket.temp.pushBranch": {
    tempTicket: LocalTempTicketRecord;
    remote: string;
    branch: string;
    commitSha: string;
    pushedAt: string;
    committed: boolean;
  };
  "ticket.temp.cleanup": {
    tempTicket: LocalTempTicketRecord;
    closedSessionIds: string[];
    removedWorktreeId?: string;
    branch?: string;
  };
  "ticket.temp.spawnFormal": { tempTicket: LocalTempTicketRecord; epic: TicketEpicRecord; formalTicket: TeamTicketRecord };
  "ticket.attachment.read": { attachment: TicketAttachmentPayload };
  "ticket.attachment.add": { ticket: TeamTicketRecord; added: TicketAttachmentMeta[] };
  "ticket.attachment.delete": { ticket: TeamTicketRecord; deletedId: string };
  "ticket.comment.add": { ticket: TeamTicketRecord; comment: TicketCommentRecord };
  "ticket.split.propose": { proposal: TicketSplitProposal };
  "ticket.split.publish": { epic: TicketEpicRecord; tickets: TeamTicketRecord[] };
  "ticket.create": { epic: TicketEpicRecord; ticket: TeamTicketRecord };
  "ticket.epic.update": { epic: TicketEpicRecord };
  "ticket.epic.delete": { deletedEpicId: string; deletedTicketIds: string[] };
  "ticket.batch.update": {
    updated: TeamTicketRecord[];
    skipped: Array<{ ticketId: string; reason: string }>;
  };
  "ticket.batch.delete": {
    deletedIds: string[];
    skipped: Array<{ ticketId: string; reason: string }>;
    cleanedDependentIds: string[];
  };
  "ticket.epic.autorun": { autoRun?: EpicAutoRunRecord };
  "ticket.epic.delivery.inspect": { delivery: EpicDeliveryState };
  "ticket.epic.land": { delivery: EpicDeliveryState };
  "ticket.epic.train.list": { entries: MergeTrainEntry[] };
  "ticket.epic.cleanup": { delivery: EpicDeliveryState };
  "ticket.epic.policy.set": { policy: EpicLandPolicy };
  "ticket.epic.git.status": EpicGitStatusSnapshot;
  "ticket.epic.git.push": {
    delivery: EpicDeliveryState;
    gitDelivery: TicketGitDeliveryRecord;
    pullRequest?: EpicPullRequestRecord;
    strategy: EpicGitPushStrategy;
    rebased: boolean;
  };
  "ticket.claim": { ticket: TeamTicketRecord; worktree?: WorktreeRecord; session?: AgentSessionRecord; warning?: string };
  "ticket.claim.batch": {
    claimed: Array<{ ticket: TeamTicketRecord; worktree?: WorktreeRecord; session?: AgentSessionRecord; warning?: string }>;
    failed: Array<{ ticketId: string; reason: string }>;
  };
  "ticket.update": { ticket: TeamTicketRecord };
  "ticket.delete": { deletedId: string };
  "ticket.sync": { syncedEpics: number; syncedTickets: number; remoteSynced: boolean; note: string };
  "ticket.git.status": TicketGitStatusSnapshot;
  "ticket.git.push": {
    ticket: TeamTicketRecord;
    delivery: TicketGitDeliveryRecord;
    committed: boolean;
  };
  "ticket.verify.run": { verification?: TicketVerificationRecord; cancelled?: boolean };
  "team.pipeline.start": { pipeline: TeamReviewPipelineRecord & { warning?: string } };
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
  | { kind: "plugin.answer"; id: string; allow: boolean }
  | { kind: "desktop.ready"; activeWorktreeId?: string }
  | { kind: "desktop.response"; id: string; result?: DesktopResult; error?: string }
  | { kind: "ping" }
  | { kind: "pty.attach"; terminalId: string; cols?: number; rows?: number }
  | { kind: "pty.detach"; terminalId: string }
  | { kind: "pty.input"; terminalId: string; data: string }
  | { kind: "pty.focus"; terminalId: string; focused: boolean }
  | { kind: "pty.resize"; terminalId: string; cols: number; rows: number };

// WebSocket Server -> Client Messages
export type WsServerMessage =
  | { kind: "plugin.confirm"; request: PluginConsent }
  | { kind: "plugin.dismiss"; id: string }
  | { kind: "plugin.changed" }
  | { kind: "events.updated" }
  | ({ kind: "turn.snapshot" } & FlowCommandResultMap["session.turn"])
  | { kind: "desktop.request"; id: string; worktreeId: string; request: DesktopNavigation }
  | { kind: "pong" }
  | { kind: "state.snapshot"; snapshot: AppStateSnapshot; connectionId?: string }
  | { kind: "files.changed"; worktreeId: string }
  | { kind: "domain.event"; event: DomainEventRecord; snapshot: AppStateSnapshot }
  | { kind: "pty.scrollback"; terminalId: string; data: string }
  | { kind: "pty.output"; terminalId: string; data: string }
  | { kind: "pty.exit"; terminalId: string; exitCode: number }
  | {
      kind: "session.stream";
      sessionId: string;
      messageId: string;
      revision?: number;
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
