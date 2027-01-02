// Core Domain Models synthesizing Orca (Worktrees, Chat|CLI Sessions, Gates, Bots)
// and T3 Code (Event-Projected State, Provider Adapters, Plans, JSON + .ts Workflows)

import type { AgentProviderId } from "./agentCatalog.js";
import type { AgentApproval, AgentPermission, AgentSettings, NetworkProxySummary } from "./agents.js";
import type { BotShareState, ProjectConfig, ProjectConfigSyncState } from "./projectSpace.js";
export type { AgentProviderId } from "./agentCatalog.js";
export type SessionSurfaceMode = "chat" | "cli";
export type PermissionPolicy = "plan_readonly" | "worktree_write";

export interface AgentModel {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort?: string;
  supportsFast?: boolean;
}

export interface AgentModelCatalog {
  models?: AgentModel[];
  defaultModel?: string;
  defaultEffort?: string;
}

export interface QuotaBucket {
  label: string;
  usedPercent: number;
  resetAt?: string;
}

/** Account limits only. Never include raw provider responses or credentials. */
export interface AgentQuota {
  providerId: AgentProviderId;
  status: "ok" | "unauthenticated" | "expired" | "unavailable" | "rate_limited" | "error";
  planType: string | null;
  /** Highest utilization across reported windows. A balance alone has no denominator. */
  usedPercent: number | null;
  buckets: QuotaBucket[];
  balances?: { currency: string; amount: number }[];
  fetchedAt: string;
  retryAt?: string;
}

export interface AgentCliHealth extends AgentModelCatalog {
  providerId: AgentProviderId;
  displayName: string;
  installed: boolean;
  enabled?: boolean;
  binaryPath?: string;
  chatBinaryPath?: string;
  version?: string;
  npmPackage?: string;
  /** Observed during a real connection, without launching extra CLI sessions. */
  supportsImageInput?: boolean;
  supportsStructuredChat: boolean;
  supportsInteractiveCli: boolean;
  supportsSessionResume: boolean;
  defaultFast?: boolean;
}

export type GitUploadMode = "direct_main" | "branch_pr";

export interface ProjectGitDeliveryPolicy {
  uploadMode: GitUploadMode;
  remoteName?: string;
  branchPrefix?: string;
}

export interface ProjectRecord extends ProjectConfig {
  id: string;
  name: string;
  repoPath: string;
  defaultBranch: string;
  isGitRepo: boolean;
  configSync?: ProjectConfigSyncState;
  gitDeliveryPolicy?: ProjectGitDeliveryPolicy;
  createdAt: string;
  updatedAt: string;
}

// A manual planning decision, independent of Git state, running agents and tickets.
export const workspaceStages = ["todo", "in-progress", "in-review", "completed"] as const;
export type WorkspaceStage = typeof workspaceStages[number];
export const defaultWorkspaceStage = "in-progress";

export function isWorkspaceStage(value: unknown): value is WorkspaceStage {
  return workspaceStages.some(stage => stage === value);
}

export interface WorktreeRecord {
  id: string;
  projectId: string;
  name: string;
  branch: string;
  path: string;
  baseRef: string;
  baseCommit: string;
  isMainCheckout: boolean;
  parentWorktreeId?: string;
  status: "ready" | "busy" | "dirty" | "archived";
  stage?: WorkspaceStage;
  comment?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MainPreviewRecord {
  projectId: string;
  mainWorktreeId: string;
  sourceWorktreeId: string;
  sourceBranch: string;
  originalBranch?: string;
  originalHead: string;
  snapshotCommit: string;
  startedAt: string;
  updatedAt: string;
}

export interface ChangedFileEntry {
  path: string;
  status: "M" | "A" | "D" | "R" | "U" | "?";
  additions: number;
  deletions: number;
}

export interface GitIndexSnapshot {
  revision: string;
  branch: string;
  files: { path: string; staged: boolean; unstaged: boolean; status: string; unstagedStatus?: string }[];
  stagedDiff: string;
  unstagedDiff: string;
}

export interface WorktreeDiffSnapshot {
  worktreeId: string;
  branch: string;
  gitOperation?: import("./integration.js").IntegrationOperation;
  baseCommit: string;
  headCommit: string;
  isClean: boolean;
  changedFiles: ChangedFileEntry[];
  unifiedDiff: string;
  truncated?: boolean;
  error?: string;
  capturedAt: string;
}

export interface TerminalSessionRecord {
  id: string;
  worktreeId: string;
  title: string;
  shell: string;
  cwd: string;
  pid?: number;
  linkedAgentSessionId?: string;
  launchWarning?: string;
  status: "running" | "exited";
  exitCode?: number;
  cols: number;
  rows: number;
  createdAt: string;
}

// Forward-compatible Session / Plan / Workflow / TeamWork types for Steps 2-5
export interface SessionToolEvent {
  id: string;
  name: string;
  summary: string;
  status: "running" | "done" | "error";
  outputPreview?: string;
  files?: { path: string; action: "read" | "add" | "update" | "delete" }[];
}

export interface ChatImage {
  name: string;
  mime: "image/png" | "image/jpeg" | "image/webp";
  base64: string;
}

/** Offset in the original transcript, before the inter-item LF. Tool order is
 * unknown for histories restored from native text-only records. */
export interface ReplyPart {
  id: string;
  phase?: "commentary" | "final_answer" | "plan";
  offset: number;
  toolCount?: number;
}

export interface SessionMessageRecord {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  source: "chat" | "cli_imported";
  externalId?: string;
  imageCount?: number;
  /** Ephemeral, excluded from history. null reserves a native turn even if the provider abstains. */
  promptSuggestion?: string | null;
  /** Assistant message of the running turn that acknowledged this input. */
  steeredTo?: string;
  content: string;
  thinking?: string;
  replyParts?: ReplyPart[];
  toolEvents: SessionToolEvent[];
  /** Only present on an active reply. Never inject transport status into a prompt. */
  progress?: TurnProgress;
  streamRevision?: number;
  /** Wall time including workspace preparation and finalization. */
  durationMs?: number;
  status: "streaming" | "completed" | "aborted" | "error";
  createdAt: string;
}

export type TurnProgress =
  | "checkpoint" | "starting" | "resuming" | "waiting" | "thinking"
  | "tool" | "responding" | "compacting" | "retrying" | "generating_image"
  | "finishing" | "stopping";

/** Latest context window for one chat. Never a cumulative billing total. */
export interface AgentContextUsage {
  usedTokens: number;
  windowTokens: number;
  estimated: boolean;
}

export type AgentStreamEvent =
  | { type: "turn_progress"; progress: TurnProgress }
  | { type: "session_init"; providerSessionId: string; transcriptPath?: string }
  | { type: "prompt_suggestion"; text: string }
  | { type: "context_usage"; providerSessionId: string; usage?: AgentContextUsage }
  | { type: "thinking_delta"; text: string }
  | { type: "text_delta"; text: string; item?: Pick<ReplyPart, "id" | "phase"> }
  | { type: "tool_activity"; tool: SessionToolEvent }
  | { type: "turn_done"; outputText: string; exitCode: number; durationMs: number; nativeSuggestion?: boolean }
  | { type: "turn_error"; message: string };

export interface QueuedPrompt {
  id: string;
  preview: string;
  imageCount: number;
  revision?: number;
  unconfirmed?: boolean;
}

export type QueuePauseReason = "manual" | "edit" | "failed" | "stopped" | "restart" | "changed" | "idle";

export type SendNow =
  | { kind: "send" }
  | { kind: "steer"; turnId: string }
  | { kind: "interrupt"; turnId: string; confirmed: true };

export interface AgentSessionRecord {
  id: string;
  projectId: string;
  worktreeId: string;
  title: string;
  providerId: AgentProviderId;
  model?: string;
  effort?: string;
  fast?: boolean;
  botId?: string;
  lastMessage?: string;
  /** The last inherited reply has a new local id, independent of its source. */
  forkedFrom?: { sessionId: string; messageId: string; inheritedMessageId: string; historyOnly?: boolean };
  lastMessageStatus?: SessionMessageRecord["status"];
  queue?: { paused: boolean; pauseReason?: QueuePauseReason; items: QueuedPrompt[] };
  /** Live chat turn only. No action means the adapter can only queue input. */
  turn?: { id: string; action?: "steer" | "interrupt"; sendingId?: string };
  surface: SessionSurfaceMode; // Orca-style seamless Chat | CLI toggle
  policy: AgentPermission;
  providerSessionId?: string; // Underlying CLI session UUID for --resume
  transcriptPath?: string;
  activeTerminalId?: string;
  cliStartedAt?: string;
  lastTurnCompletedAt?: string;
  contextUsage?: AgentContextUsage;
  status: "idle" | "running" | "waiting_gate" | "error";
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceFile {
  path: string;
  text: string;
  version: string;
}

export interface WorkspaceMatch {
  path: string;
  line: number;
  preview: string;
  /** Disk revision used to compute positional hits, including line endings. */
  fileVersion?: string;
  /** One-based column, zero-based preview offset and length in UTF-16 code units. */
  column?: number;
  previewOffset?: number;
  matchLength?: number;
}

export type PlanDecisionAction = "pending" | "take" | "skip" | "needs_work";

export interface PlanStepItem {
  id: string;
  order: number;
  title: string;
  description: string;
  targetFiles: string[];
  verificationCommand?: string;
  decision: PlanDecisionAction;
  reviewerNote?: string;
}

export interface PlanRecord {
  id: string;
  projectId: string;
  worktreeId: string;
  arenaGroupId?: string;
  parentPlanId?: string;
  version: number;
  title: string;
  prompt: string;
  providerId: AgentProviderId;
  strategyLabel?: string;
  baseCommit: string;
  summary: string;
  steps: PlanStepItem[];
  risks: string[];
  status: "draft" | "reviewing" | "approved" | "executing" | "completed" | "superseded";
  raceWorktreeId?: string;
  raceStatus?: "idle" | "running" | "passed" | "failed";
  raceVerifyCommand?: string;
  raceVerifyOutput?: string;
  raceDiffSummary?: string;
  compiledDagJson?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PlanDecisionsExport {
  exportedAt: string;
  planId: string;
  version: number;
  title: string;
  providerId: AgentProviderId;
  baseCommit: string;
  summary: {
    total: number;
    reviewed: number;
    take: number;
    skip: number;
    needsWork: number;
    pending: number;
  };
  decisions: Array<{
    stepId: string;
    order: number;
    title: string;
    decision: PlanDecisionAction;
    note?: string;
  }>;
}

export type WorkflowKind = "json_dag" | "ts_code" | "graph_v2";

export type WorkflowNodeKind =
  | "registered"
  | "agent_task"
  | "shell_verify"
  | "decision_gate"
  | "team_round"
  | "code_step";

export interface WorkflowNodeDef {
  id: string;
  title: string;
  kind: WorkflowNodeKind;
  dependsOn: string[];
  worktreeStrategy?: "inherit" | "isolated_child";
  position?: { x: number; y: number };
  config: {
    providerId?: AgentProviderId;
    policy?: PermissionPolicy;
    prompt?: string;
    command?: string;
    question?: string;
    choices?: string[];
    description?: string;
    targetFiles?: string[];
    [key: string]: unknown;
  };
}

export interface WorkflowDefinitionRecord {
  id: string;
  projectId: string;
  name: string;
  description: string;
  kind: WorkflowKind;
  version: number;
  filePath?: string;
  nodes: WorkflowNodeDef[];
  graph?: import("./workflow/types.js").WorkflowGraph;
  /** Host metadata, frozen only in the per-run definition. */
  revisions?: Record<string, string>;
  executionPlan?: import("./workflow/types.js").WorkflowRunPlan;
  tsSource?: string;
  sourcePlanId?: string;
  validationError?: string;
  createdAt: string;
  updatedAt: string;
}

export type WorkflowNodeRunStatus =
  | "pending"
  | "ready"
  | "running"
  | "waiting_gate"
  | "completed"
  | "failed"
  | "skipped";

export interface WorkflowNodeRunState {
  nodeId: string;
  title: string;
  kind: WorkflowNodeKind;
  dependsOn: string[];
  worktreeStrategy?: "inherit" | "isolated_child";
  status: WorkflowNodeRunStatus;
  worktreeId?: string;
  gateId?: string;
  output?: unknown;
  outputPreview?: string;
  attemptId?: string;
  sourceAttemptId?: string;
  artifacts?: import("./workflow/types.js").WorkflowArtifactRef[];
  verdict?: "pass" | "fail";
  decision?: "accepted" | "rejected";
  excluded?: boolean;
  error?: string;
  startedAt?: string;
  completedAt?: string;
}

export type WorkflowRunStatus =
  | "running"
  | "waiting_gate"
  | "paused"
  | "completed"
  | "stopped"
  | "failed"
  | "canceled";

export interface WorkflowRunRecord {
  id: string;
  workflowId: string;
  workflowVersion?: number;
  workflowName: string;
  workflowKind: WorkflowKind;
  projectId: string;
  worktreeId: string;
  title: string;
  status: WorkflowRunStatus;
  input: Record<string, unknown>;
  nodes: WorkflowNodeRunState[];
  result?: unknown;
  stopReason?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DecisionGateRecord {
  id: string;
  projectId: string;
  sourceType: "workflow" | "plan" | "teamwork" | "session";
  sourceId: string;
  title: string;
  question: string;
  options: Array<{
    id: string;
    label: string;
    description?: string;
    recommended?: boolean;
  }>;
  evidenceSummary?: string;
  status: "needs_you" | "resolved" | "canceled";
  resolution?: {
    optionId: string;
    note?: string;
    resolvedAt: string;
  };
  createdAt: string;
}

export type BotRoleType =
  | "coordinator"
  | "architect"
  | "implementer"
  | "reviewer"
  | "qa"
  | "custom";

export interface RoleBotRecord {
  id: string;
  name: string;
  role: BotRoleType;
  providerId: AgentProviderId;
  model?: string;
  effort?: string;
  policy: PermissionPolicy;
  systemPrompt: string;
  memoryRules: string[];
  /** Missing or empty means global. Scope is independent of repository sharing. */
  projectIds?: string[];
  /** Defaults to private for legacy records and new bots. */
  shareState?: BotShareState;
  isBuiltin: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TeamPipelineRoundRecord {
  roundNumber: number;
  writerSummary: string;
  verifyCommand: string;
  verifyPassed: boolean;
  verifyOutput: string;
  diffSummary: string;
  reviewerVerdict: "approved" | "changes_requested" | "policy_violation";
  blockers: string[];
  reviewerReport: string;
  completedAt: string;
}

export interface TeamReviewPipelineRecord {
  id: string;
  projectId: string;
  worktreeId: string;
  title: string;
  objective: string;
  allowedScope?: string;
  verifyCommand: string;
  coordinatorBotId: string;
  writerBotId: string;
  reviewerBotId: string;
  maxReworkRounds: number;
  currentRound: number;
  status: "running" | "approved" | "escalated_gate" | "handed_off" | "failed" | "canceled";
  gateId?: string;
  rounds: TeamPipelineRoundRecord[];
  finalReport?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export type TeamDeliverableKind = "plan" | "decision_gate" | "report";

export interface TeamRoomRecord {
  id: string;
  projectId: string;
  worktreeId: string;
  name: string;
  topic: string;
  moderatorBotId: string;
  memberBotIds: string[];
  maxRounds: number;
  currentRound: number;
  deliverableKind: TeamDeliverableKind;
  status: "idle" | "running" | "converged" | "escalated_gate";
  deliverablePlanId?: string;
  deliverableGateId?: string;
  deliverableSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TeamRoomMessageRecord {
  id: string;
  roomId: string;
  round: number;
  senderType: "human" | "bot" | "system";
  senderBotId?: string;
  senderName: string;
  senderRole?: BotRoleType;
  mentionedBotIds: string[];
  content: string;
  createdAt: string;
}

export interface DomainEventRecord {
  seq: number;
  id: string;
  type: string;
  entityId: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export type TicketPriority = "P0" | "P1" | "P2" | "P3";
export const TICKET_KINDS = ["feature", "bug", "polish", "task"] as const;
export type TicketKind = (typeof TICKET_KINDS)[number];
export const DEFAULT_FORMAL_TICKET_KIND: TicketKind = "feature";
export const DEFAULT_TEMP_TICKET_KIND: TicketKind = "bug";

export function isTicketKind(value: unknown): value is TicketKind {
  return typeof value === "string" && (TICKET_KINDS as readonly string[]).includes(value);
}

export const TICKET_COMMENT_KINDS = ["comment", "reject", "status_change"] as const;
export type TicketCommentKind = (typeof TICKET_COMMENT_KINDS)[number];

export interface TicketCommentRecord {
  id: string;
  author: string;
  body: string;
  kind?: TicketCommentKind;
  createdAt: string;
}

export interface TeamMemberRecord {
  id: string;
  name: string;
  handle: string;
  avatarIndex?: number;
  online?: boolean;
  lastSeenAt: string;
}

/** Minimum Team Hub ticket schema protocol version required by this Flow client. */
export const EXPECTED_HUB_SCHEMA_VERSION = 2;

export const HUB_VERSION_AFFECTED_FIELDS =
  "缺陷类别（feature/bug/polish/task）、评论、标签、提单人/验收人及详细描述";

export interface TeamHubStatus {
  paired: boolean;
  connected: boolean;
  serverUrl?: string;
  hubName?: string;
  hubVersion?: string;
  hubSchemaVersion?: number;
  expectedSchemaVersion?: number;
  versionWarning?: string;
  self?: TeamMemberRecord;
  members: TeamMemberRecord[];
  lastError?: string;
}

export function formatHubVersionLabel(hubVersion?: string): string {
  const trimmed = hubVersion?.trim();
  if (!trimmed) return "未知版本（旧版 Hub）";
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`;
}

export function evaluateTeamHubVersionWarning(
  hubVersion: string | undefined,
  hubSchemaVersion: number | undefined,
  expectedSchemaVersion: number = EXPECTED_HUB_SCHEMA_VERSION,
): string | undefined {
  if (
    typeof hubSchemaVersion === "number" &&
    Number.isInteger(hubSchemaVersion) &&
    hubSchemaVersion >= expectedSchemaVersion
  ) {
    return undefined;
  }
  const versionLabel = formatHubVersionLabel(hubVersion);
  if (typeof hubSchemaVersion !== "number" || !Number.isInteger(hubSchemaVersion) || hubSchemaVersion < 1) {
    return `远端 Team Hub 为 ${versionLabel}（未返回协议版本号，当前客户端要求 schema v${expectedSchemaVersion}），继续写入可能静默丢弃${HUB_VERSION_AFFECTED_FIELDS}等新字段，请升级远端 Hub。`;
  }
  return `远端 Team Hub（${versionLabel}，协议 schema v${hubSchemaVersion}）低于当前客户端要求（schema v${expectedSchemaVersion}），继续写入可能静默丢弃${HUB_VERSION_AFFECTED_FIELDS}等新字段，请升级远端 Hub。`;
}

export function resolveTeamHubVersionWarning(hub: TeamHubStatus): string | undefined {
  if (!hub.paired) return undefined;
  if (typeof hub.versionWarning === "string" && hub.versionWarning.trim()) {
    return hub.versionWarning.trim();
  }
  const expected = hub.expectedSchemaVersion ?? EXPECTED_HUB_SCHEMA_VERSION;
  if (typeof hub.hubSchemaVersion === "number") {
    return evaluateTeamHubVersionWarning(hub.hubVersion, hub.hubSchemaVersion, expected);
  }
  if (hub.connected && hub.expectedSchemaVersion !== undefined) {
    return evaluateTeamHubVersionWarning(hub.hubVersion, hub.hubSchemaVersion, expected);
  }
  return undefined;
}

export interface TicketAttachmentMeta {
  id: string;
  name: string;
  kind: "image" | "text";
  mime: string;
  sizeBytes: number;
}

export type TicketAttachmentPayload = TicketAttachmentMeta & { base64?: string; text?: string };
export type TicketAttachmentInput = Pick<TicketAttachmentPayload, "name" | "mime" | "base64" | "text">;

export interface LocalTempTicketRecord {
  id: string;
  projectId: string;
  title: string;
  summary: string;
  kind?: TicketKind;
  status: "local_fixing" | "pending_handoff" | "done";
  priority: TicketPriority;
  worktreeId?: string;
  branch?: string;
  sessionId?: string;
  pushedRemote?: string;
  pushedBranch?: string;
  pushedCommit?: string;
  pushedAt?: string;
  cleanedUpAt?: string;
  attachments?: TicketAttachmentMeta[];
  linkedFormalTicketId?: string;
  /** Short IDs can coincide in the local Git pool and on different Hubs. */
  linkedFormalCreatedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type TicketStatus = "open" | "in_progress" | "in_review" | "done";
export type TicketUiVerifyMode = "none" | "split_preview" | "diff_panel";

export interface TicketEpicRecord {
  id: string;
  nextTicketNumber?: number;
  projectId: string;
  title: string;
  summary: string;
  branchSlug?: string;
  sourceSessionId?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface TicketChecklistItem {
  id: string;
  text: string;
  checked: boolean;
}

export interface TicketUiVerifySlot {
  mode: TicketUiVerifyMode;
  targetUrl?: string;
  baselineNote?: string;
}

export const UI_REVIEW_DECISIONS = ["pending", "approved", "changes_requested", "rejected"] as const;
export type UiReviewDecision = (typeof UI_REVIEW_DECISIONS)[number];

export const UI_REVIEW_KINDS = ["compare", "gallery"] as const;
export type UiReviewKind = (typeof UI_REVIEW_KINDS)[number];

export interface UiReviewImageMeta extends Pick<ChatImage, "name" | "mime"> {
  id: string;
  sizeBytes: number;
}

export interface UiReviewFrameMeta extends UiReviewImageMeta {
  label: string;
  sourcePath?: string;
}

export interface UiReviewFrameInput {
  image: ChatImage;
  label?: string;
  sourcePath?: string;
}

export interface UiReviewFramePatch {
  frameId: string;
  label?: string;
  /** Pass null to clear sourcePath. */
  sourcePath?: string | null;
  image?: ChatImage;
}

export interface UiReviewFrameImage {
  id: string;
  label: string;
  sourcePath?: string;
  image: ChatImage;
}

export type UiReviewArtifactSource = "workspace" | "session_file" | "session_image";

export interface UiReviewArtifactCandidate {
  id: string;
  source: UiReviewArtifactSource;
  relativePath?: string;
  sessionId?: string;
  messageId?: string;
  imageIndex?: number;
  name: string;
  mime: ChatImage["mime"];
  sizeBytes: number;
  modifiedAt: string;
  changedInWorktree?: boolean;
  tooLarge?: boolean;
}

export interface UiReviewCaptureSource {
  relativePath?: string;
  sessionImage?: {
    sessionId: string;
    messageId: string;
    imageIndex: number;
  };
  label?: string;
}

export interface UiReviewItemRecord {
  id: string;
  projectId: string;
  ticketId?: string;
  kind: UiReviewKind;
  title: string;
  description: string;
  /** Present for "compare" items; undefined for "gallery" items. */
  before?: UiReviewImageMeta;
  /** Present for "compare" items; undefined for "gallery" items. */
  after?: UiReviewImageMeta;
  /** Ordered frames list: [before, after] for "compare", 1..N frames for "gallery". */
  frames: UiReviewFrameMeta[];
  decision: UiReviewDecision;
  decisionNote?: string;
  decidedAt?: string;
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TicketAgentSpec {
  providerId: AgentProviderId;
  model?: string;
  effort?: string;
  fast?: boolean;
  botId?: string;
}

export interface TicketSplitDraftItem {
  tempKey: string;
  kind?: TicketKind;
  branchSlug?: string;
  assignee?: string;
  reporter?: string;
  reviewer?: string;
  agentSpec?: TicketAgentSpec;
  title: string;
  priority: TicketPriority;
  useCase: string;
  description?: string;
  tags?: string[];
  dependsOn: string[];
  acceptance: string[];
  verifyCommand?: string;
  uiVerify?: TicketUiVerifySlot;
  targetPaths?: string[];
}

export interface TicketSplitProposal {
  epicTitle: string;
  epicSummary: string;
  branchSlug?: string;
  tickets: TicketSplitDraftItem[];
}

export interface TicketGitDeliveryRecord {
  remote: string;
  branch: string;
  commitSha: string;
  pushedAt: string;
  pushedBy: string;
  compareUrl?: string;
}

export interface GitRemoteInfo {
  name: string;
  url: string;
}

export interface TicketGitFileEntry {
  path: string;
  staged: boolean;
  unstaged: boolean;
  status: string;
}

export interface TicketGitStatusSnapshot {
  ticketId: string;
  projectId: string;
  worktreeId: string;
  revision: string;
  branch: string;
  defaultBranch: string;
  headCommit: string;
  policy: ProjectGitDeliveryPolicy;
  remotes: GitRemoteInfo[];
  selectedRemote?: string;
  targetBranch: string;
  suggestedBranch?: string;
  uncommittedFiles: TicketGitFileEntry[];
  hasUncommittedChanges: boolean;
  ahead: number;
  behind: number;
  remoteBranchExists: boolean;
  compareUrl?: string;
  latestDelivery?: TicketGitDeliveryRecord;
  upToDateWithDelivery: boolean;
  canPush: boolean;
  blockReason?: string;
  defaultCommitMessage?: string;
}

export type EpicGitPushStrategy = "direct_main" | "cherry_pick_pr" | "worktree_pr";

export type EpicPullRequestState = "OPEN" | "MERGED" | "CLOSED";

export interface EpicPullRequestRecord {
  number: number;
  url: string;
  state: EpicPullRequestState;
  title?: string;
  draft?: boolean;
  headBranch?: string;
  baseBranch?: string;
  headSha?: string;
  createdAt?: string;
}

export interface EpicPrCommitSummary {
  sha?: string;
  subject: string;
}

const EPIC_PR_TITLE_MAX_LEN = 256;
const EPIC_PR_BODY_MAX_LEN = 60_000;
const CONVENTIONAL_PREFIX_RE = /^(?:feat|fix|chore|docs|refactor|test|perf|ci|build|style)(?:\([^)\r\n]+\))?!?:\s*/i;

export function sanitizePrSingleLine(text: string): string {
  return text
    .replace(/\0/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizePrMultiline(text: string): string {
  return text
    .replace(/\0/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, "")
    .trim();
}

export function inferEpicCommitType(tickets: ReadonlyArray<Pick<TeamTicketRecord, "kind">>): "fix" | "feat" {
  return tickets.length > 0 && tickets.every(t => t.kind === "bug") ? "fix" : "feat";
}

export function buildEpicPrTitle(
  epic: Pick<TicketEpicRecord, "id" | "title">,
  tickets: ReadonlyArray<Pick<TeamTicketRecord, "kind">>,
  scope = "tickets",
): string {
  const type = inferEpicCommitType(tickets);
  const cleanScope = sanitizePrSingleLine(scope).replace(/[():\s]/g, "") || "tickets";
  const cleanId = sanitizePrSingleLine(epic.id);
  const rawTitle = sanitizePrSingleLine(epic.title);
  const stripped = rawTitle.replace(CONVENTIONAL_PREFIX_RE, "").trim() || rawTitle;
  const suffix = cleanId && !stripped.endsWith(`(${cleanId})`) ? ` (${cleanId})` : "";
  const prefix = `${type}(${cleanScope}): `;
  const maxSubjectLen = Math.max(1, EPIC_PR_TITLE_MAX_LEN - prefix.length - suffix.length);
  const baseSubject = stripped || cleanId || "update";
  const finalSubject = baseSubject.length > maxSubjectLen
    ? `${baseSubject.slice(0, Math.max(1, maxSubjectLen - 1)).trimEnd()}…`
    : baseSubject;
  return `${prefix}${finalSubject}${suffix}`.slice(0, EPIC_PR_TITLE_MAX_LEN);
}

export function buildEpicPrBody(
  epic: Pick<TicketEpicRecord, "id" | "title" | "summary">,
  tickets: ReadonlyArray<Pick<TeamTicketRecord, "id" | "title" | "kind" | "priority" | "useCase" | "status">>,
  commits?: ReadonlyArray<EpicPrCommitSummary>,
): string {
  const lines: string[] = [];
  const cleanId = sanitizePrSingleLine(epic.id);
  const cleanTitle = sanitizePrSingleLine(epic.title);
  const cleanSummary = sanitizePrMultiline(epic.summary ?? "");

  lines.push("## 母单概要");
  lines.push(`- **母单**：${[cleanId, cleanTitle].filter(Boolean).join(" · ") || "未命名母单"}`);
  if (cleanSummary) {
    lines.push(`- **说明**：${cleanSummary.replace(/\n+/g, " ")}`);
  }

  if (tickets.length > 0) {
    lines.push("", "## 子单清单");
    for (const ticket of tickets) {
      const done = ticket.status === "done" ? "x" : " ";
      const kind = ticket.kind ?? DEFAULT_FORMAL_TICKET_KIND;
      const tId = sanitizePrSingleLine(ticket.id);
      const tTitle = sanitizePrSingleLine(ticket.title);
      const tUseCase = sanitizePrSingleLine(ticket.useCase ?? "");
      lines.push(`- [${done}] \`${tId}\` [${kind} · ${ticket.priority}] ${tTitle}`);
      if (tUseCase) {
        lines.push(`  - 用例：${tUseCase}`);
      }
    }
  }

  const cleanCommits = (commits ?? [])
    .map(c => ({
      sha: c.sha ? sanitizePrSingleLine(c.sha).slice(0, 12) : "",
      subject: sanitizePrSingleLine(c.subject),
    }))
    .filter(c => c.subject.length > 0);
  if (cleanCommits.length > 0) {
    lines.push("", "## 提交摘要");
    for (const commit of cleanCommits) {
      lines.push(commit.sha ? `- \`${commit.sha}\` ${commit.subject}` : `- ${commit.subject}`);
    }
  }

  const body = lines.join("\n").trim();
  return body.length > EPIC_PR_BODY_MAX_LEN
    ? `${body.slice(0, EPIC_PR_BODY_MAX_LEN - 1).trimEnd()}…`
    : body;
}

export function buildEpicPrDraft(
  epic: Pick<TicketEpicRecord, "id" | "title" | "summary">,
  tickets: ReadonlyArray<Pick<TeamTicketRecord, "id" | "title" | "kind" | "priority" | "useCase" | "status">>,
  commits?: ReadonlyArray<EpicPrCommitSummary>,
  scope = "tickets",
): { title: string; body: string } {
  return {
    title: buildEpicPrTitle(epic, tickets, scope),
    body: buildEpicPrBody(epic, tickets, commits),
  };
}

export interface EpicGitStatusSnapshot {
  projectId: string;
  epicId: string;
  revision: string;
  strategy: EpicGitPushStrategy;
  policy: ProjectGitDeliveryPolicy;
  defaultBranch: string;
  remotes: GitRemoteInfo[];
  selectedRemote?: string;
  targetBranch: string;
  suggestedBranch?: string;
  sourceWorktreeId?: string;
  sourceBranch?: string;
  headCommit?: string;
  landedCommit?: string;
  remoteDefaultCommit?: string;
  needsRebase: boolean;
  hasUncommittedChanges: boolean;
  ahead: number;
  behind: number;
  remoteBranchExists: boolean;
  verifyCommands: string[];
  conflictFiles: string[];
  compareUrl?: string;
  githubRepo?: string;
  pullRequest?: EpicPullRequestRecord;
  suggestedPrTitle?: string;
  suggestedPrBody?: string;
  prCheckError?: string;
  latestDelivery?: TicketGitDeliveryRecord;
  upToDateWithDelivery: boolean;
  canPush: boolean;
  blockReason?: string;
}

export interface TicketLinkedTempRef {
  tempId: string;
  reporter: string;
  originKey?: string;
  branch?: string;
  pushedRemote?: string;
  pushedBranch?: string;
  pushedCommit?: string;
  pushedAt?: string;
  title?: string;
  summary?: string;
}

export interface TeamTicketRecord extends Omit<TicketSplitDraftItem, "tempKey" | "acceptance"> {
  id: string;
  epicId: string;
  projectId: string;
  status: TicketStatus;
  acceptance: TicketChecklistItem[];
  comments?: TicketCommentRecord[];
  attachments?: TicketAttachmentMeta[];
  linkedTempRef?: TicketLinkedTempRef;
  worktreeId?: string;
  branch?: string;
  sessionId?: string;
  gitDelivery?: TicketGitDeliveryRecord;
  createdAt: string;
  updatedAt: string;
}

/** Local to this checkout. Team ticket sync must never opt another user in. */
export interface EpicLandPolicy {
  autoLand: boolean;
  mode: "squash" | "merge";
  cleanupWorktree: boolean;
  verifyCommand?: string;
  autoResolveConflicts?: boolean;
}

export type EpicDeliveryStatus =
  | "unavailable" | "no_changes" | "ready" | "base_dirty" | "conflict" | "blocked" | "landed";

export type EpicLandedSource = "local" | "squash_equivalent" | "patch_equivalent" | "remote_pr_confirmed";

export type MergeTrainPhase =
  | "queued"
  | "preflight"
  | "rebasing"
  | "ai_resolving"
  | "verifying"
  | "landing"
  | "cleanup";

export interface MergeTrainEntry {
  projectId: string;
  epicId: string;
  worktreeId?: string;
  branch?: string;
  baseBranch?: string;
  /** 1-based FIFO position within the project's merge train (1 = currently active). */
  position: number;
  phase: MergeTrainPhase;
  autoResolveConflicts: boolean;
  sessionId?: string;
  conflictFiles?: string[];
  origHead?: string;
  enqueuedAt: string;
  updatedAt: string;
}

export interface EpicDeliveryState {
  projectId: string;
  epicId: string;
  policy: EpicLandPolicy;
  status: EpicDeliveryStatus;
  reason?: string;
  worktreeId?: string;
  branch?: string;
  headCommit?: string;
  hasUncommittedChanges?: boolean;
  baseWorktreeId?: string;
  baseBranch?: string;
  baseCommit?: string;
  conflictFiles: string[];
  landedCommit?: string;
  landedAt?: string;
  landedSource?: EpicLandedSource;
  mode?: EpicLandPolicy["mode"];
  cleanedUp?: boolean;
  cleanupError?: string;
  gitDelivery?: TicketGitDeliveryRecord;
  pullRequest?: EpicPullRequestRecord;
  train?: MergeTrainEntry;
  gateId?: string;
  aiConflictSessionId?: string;
  rolledBackTo?: string;
}

export interface EpicAutoRunRecord {
  epicId: string;
  projectId: string;
  worktreeId?: string;
  branch?: string;
  status: "running" | "paused" | "completed" | "failed";
  activeTicketId?: string;
  activeSessionId?: string;
  completedTicketIds: string[];
  verifiedHead?: string;
  delivery?: EpicDeliveryState;
  train?: MergeTrainEntry;
  lastError?: string;
  updatedAt: string;
}

export const TICKET_VERIFICATION_STATUSES = [
  "running",
  "passed",
  "failed",
  "timeout",
  "cancelled",
] as const;

export type TicketVerificationStatus = (typeof TICKET_VERIFICATION_STATUSES)[number];

export type TicketVerificationSource = "manual" | "autorun";

export interface TicketVerificationRecord {
  projectId: string;
  ticketId: string;
  worktreeId?: string;
  branch?: string;
  command: string;
  status: TicketVerificationStatus;
  source: TicketVerificationSource;
  exitCode?: number;
  durationMs?: number;
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  outputLog: string;
  truncated?: boolean;
}

/** A binding refers to one physical checkout, never to a branch name alone. */
export interface GroupBinding {
  rootId: string;
  worktreeId: string;
}
export interface WorktreeGroup {
  id: string;
  name: string;
  bindings: GroupBinding[];
}
export interface FlowProject {
  id: string;
  name: string;
  defaultRootId: string;
  revision: number;
  groups: WorktreeGroup[];
}

export interface AppStateSnapshot {
  /** Absent on older servers. Single-root projects are projected from the legacy rows. */
  flowProjects?: FlowProject[];
  projects: ProjectRecord[];
  worktrees: WorktreeRecord[];
  mainPreviews?: MainPreviewRecord[];
  terminals: TerminalSessionRecord[];
  agentSessions: AgentSessionRecord[];
  plans: PlanRecord[];
  workflows: WorkflowDefinitionRecord[];
  workflowRuns: WorkflowRunRecord[];
  roleBots: RoleBotRecord[];
  teamPipelines: TeamReviewPipelineRecord[];
  dispatches?: import("./taskDispatch.js").DispatchSummary[];
  teamRooms: TeamRoomRecord[];
  ticketEpics: TicketEpicRecord[];
  teamTickets: TeamTicketRecord[];
  ticketVerifications?: TicketVerificationRecord[];
  uiReviewItems: UiReviewItemRecord[];
  epicAutoRuns?: EpicAutoRunRecord[];
  mergeTrains?: MergeTrainEntry[];
  teamHub: TeamHubStatus;
  localTempTickets: LocalTempTicketRecord[];
  decisionGates: DecisionGateRecord[];
  installedAgents: AgentCliHealth[];
  agentQuotas?: AgentQuota[];
  agentSettings?: AgentSettings;
  agentApprovals?: AgentApproval[];
  networkProxy?: NetworkProxySummary;
  recentEvents: DomainEventRecord[];
}
