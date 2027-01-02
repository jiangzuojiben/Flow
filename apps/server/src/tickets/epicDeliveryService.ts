import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { agentPolicy, buildEpicPrDraft, canLaunch, chooseAgent, isManagedEpicBranch } from "@flow/shared";
import type {
  AgentProviderId,
  EpicAutoRunRecord,
  EpicDeliveryState,
  EpicGitPushStrategy,
  EpicGitStatusSnapshot,
  EpicLandPolicy,
  EpicPrCommitSummary,
  EpicPullRequestRecord,
  FlowCommand,
  MergeTrainEntry,
  MergeTrainPhase,
  ProjectRecord,
  TeamTicketRecord,
  TicketEpicRecord,
  TicketGitDeliveryRecord,
  WorktreeRecord,
} from "@flow/shared";
import type { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { githubRepo } from "../delivery/context.js";
import { githubApi as defaultGithubApi, type GithubApi } from "../delivery/githubApi.js";
import { createPullRequest, findPullRequestForBranch, validatePullRequestDraft } from "../delivery/publish.js";
import { DeliveryConflictError, type GitWorktreeManager } from "../git/worktreeManager.js";
import { runGit } from "../git/runGit.js";
import {
  buildCompareUrl,
  countRevList,
  fetchRemoteBranch,
  isAncestor,
  previewMergeAgainstCommit,
  pushDirectDefaultBranch,
  pushLandedCommitAsPrBranch,
  pushRefNonForce,
  resolveLandedCommitSpec,
  resolveProjectGitPolicy,
  selectProjectRemote,
  suggestEpicPrBranch,
  validateTargetBranch,
} from "../git/ticketPush.js";
import { resolveIsolatedAutoPolicy, type AgentSessionService } from "../sessions/agentSessionService.js";
import { runCommand } from "../workflow/runCommand.js";

type Target = { projectId: string; epicId: string };
type LandOptions = Partial<Pick<EpicLandPolicy, "mode" | "cleanupWorktree" | "autoResolveConflicts">>;
type Checkout = Awaited<ReturnType<GitWorktreeManager["deliveryCheckout"]>>;
type RebaseResult = {
  worktreeId: string;
  baseCommit: string;
  headCommit: string;
  verifiedHead?: string;
  conflictFiles?: string[];
  origHead?: string;
  aiResolved?: boolean;
  aiAttempted?: boolean;
  aiSessionId?: string;
  rolledBack?: boolean;
  failureReason?: string;
};
type PushedReceipt = {
  delivery: TicketGitDeliveryRecord;
  strategy?: EpicGitPushStrategy;
  landedCommit?: string;
  sourceHead?: string;
};
type RemoteVerifyFailure = {
  worktreeId: string;
  headCommit: string;
};

export interface InspectEpicGitOptions extends Target {
  remote?: string;
  targetBranch?: string;
}

export interface PushEpicGitOptions extends InspectEpicGitOptions {
  revision?: string;
  pushedBy: string;
  createPr?: boolean;
  prTitle?: string;
  prBody?: string;
  prDraft?: boolean;
}
type AutoDelivery = {
  run: EpicAutoRunRecord;
  signal: AbortSignal;
  policy: EpicLandPolicy;
  verifiedTickets?: ReadonlyMap<string, string>;
};
type DeliverySessions = Pick<
  AgentSessionService,
  "createSession" | "sendMessage" | "waitForTurnIdle" | "listMessages" | "abortTurn"
>;

interface TrainSlot {
  projectId: string;
  epicId: string;
  worktreeId?: string;
  branch?: string;
  baseBranch?: string;
  phase: MergeTrainPhase;
  autoResolveConflicts: boolean;
  sessionId?: string;
  conflictFiles?: string[];
  origHead?: string;
  enqueuedAt: string;
  updatedAt: string;
  turnReady: Promise<void>;
  grantTurn: () => void;
  cancelTurn: (error: unknown) => void;
}

class AiRebaseGateError extends Error {
  constructor(
    message: string,
    readonly conflictFiles: string[],
    readonly origHead: string,
    readonly gateId: string,
    readonly sessionId?: string,
  ) {
    super(message);
    this.name = "AiRebaseGateError";
  }
}

const defaults: EpicLandPolicy = { autoLand: false, mode: "squash", cleanupWorktree: false };
const DEFAULT_AI_REBASE_VERIFY_COMMAND = "npm run typecheck";
const DIFF_CHECK_WHITESPACE_CONFIG =
  "core.whitespace=-trailing-space,-space-before-tab,-blank-at-eof,-blank-at-eol,-cr-at-eol";
const REBASE_AND_MERGE_MARKERS = [
  "rebase-merge",
  "rebase-apply",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "sequencer",
] as const;

const TRAIN_PHASE_LABELS: Record<MergeTrainPhase, string> = {
  queued: "排队等待合入列车",
  preflight: "合入列车预检中",
  rebasing: "合入列车变基对齐最新基准分支中",
  ai_resolving: "合入列车 AI 受控变基解冲突中",
  verifying: "合入列车编译与门禁校验中",
  landing: "合入列车写入基准分支中",
  cleanup: "合入列车清理隔离工作树中",
};

function validatePolicy(policy: EpicLandPolicy) {
  if (
    (policy.mode !== "squash" && policy.mode !== "merge") ||
    typeof policy.cleanupWorktree !== "boolean" ||
    typeof policy.autoLand !== "boolean" ||
    (policy.verifyCommand !== undefined && typeof policy.verifyCommand !== "string") ||
    (policy.autoResolveConflicts !== undefined && typeof policy.autoResolveConflicts !== "boolean")
  ) {
    throw new Error("无效的母单合入策略。");
  }
  return policy;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function computeRevision(parts: Array<string | undefined>): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part ?? "").update("\0");
  }
  return hash.digest("hex");
}

async function revListLeftRight(cwd: string, leftRef: string, rightRef: string): Promise<{ ahead: number; behind: number }> {
  try {
    const { stdout } = await runGit(cwd, ["rev-list", "--left-right", "--count", `${leftRef}...${rightRef}`]);
    const [aheadRaw, behindRaw] = stdout.trim().split(/\s+/);
    return {
      ahead: Number.parseInt(aheadRaw || "0", 10) || 0,
      behind: Number.parseInt(behindRaw || "0", 10) || 0,
    };
  } catch {
    return { ahead: 0, behind: 0 };
  }
}

function describeTrainEntry(entry: MergeTrainEntry): string {
  const label = TRAIN_PHASE_LABELS[entry.phase];
  return entry.position > 1 ? `${label}（队列第 ${entry.position} 位）` : `${label}（队列第 1 位）`;
}

function resolveAiRebaseVerifyCommands(policy: EpicLandPolicy, tickets: TeamTicketRecord[]): string[] {
  const commands = [
    ...new Set(
      [...tickets.map(t => t.verifyCommand?.trim()), policy.verifyCommand?.trim()]
        .filter((cmd): cmd is string => Boolean(cmd)),
    ),
  ];
  return commands.length ? commands : [DEFAULT_AI_REBASE_VERIFY_COMMAND];
}

function linkAbortSignals(a?: AbortSignal, b?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const sources = [a, b].filter((s): s is AbortSignal => Boolean(s));
  const cleanups: Array<() => void> = [];
  for (const src of sources) {
    if (src.aborted) {
      controller.abort(src.reason ?? new Error("操作已取消"));
      return { signal: controller.signal, dispose: () => {} };
    }
    const onAbort = () => controller.abort(src.reason ?? new Error("操作已取消"));
    src.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => src.removeEventListener("abort", onAbort));
  }
  return {
    signal: controller.signal,
    dispose: () => {
      for (const fn of cleanups) fn();
    },
  };
}

const PR_LOOKUP_CACHE_TTL_MS = 30_000;

export class EpicDeliveryService {
  private readonly trainByProject = new Map<string, TrainSlot[]>();
  private readonly closingController = new AbortController();
  private readonly runVerifyCommand: typeof runCommand;
  private readonly githubApi: GithubApi;
  private readonly prLookupCache = new Map<string, { checkedAt: number; pr?: EpicPullRequestRecord }>();

  constructor(
    private readonly store: FlowSqliteStore,
    private readonly worktrees: GitWorktreeManager,
    private readonly operations = new Set<string>(),
    private readonly hooks: {
      ensureIdle?: (id: string, owner?: EpicAutoRunRecord) => void;
      beforeCleanup?: (id: string) => Promise<void>;
      refresh?: (id: string) => void;
      onTrainChanged?: (projectId: string) => void;
      sessions?: DeliverySessions;
      adapters?: AgentAdapterRegistry;
      runVerifyCommand?: typeof runCommand;
      githubApi?: GithubApi;
    } = {},
  ) {
    this.runVerifyCommand = hooks.runVerifyCommand ?? runCommand;
    this.githubApi = hooks.githubApi ?? defaultGithubApi;
  }

  close(): void {
    if (!this.closingController.signal.aborted) {
      this.closingController.abort(new Error("服务正在关闭"));
    }
  }

  listMergeTrain(projectId?: string): MergeTrainEntry[] {
    const entries: MergeTrainEntry[] = [];
    const queues = projectId !== undefined
      ? (this.trainByProject.get(projectId) ? [this.trainByProject.get(projectId)!] : [])
      : Array.from(this.trainByProject.values());
    for (const queue of queues) {
      queue.forEach((slot, index) => {
        entries.push(this.snapshotSlot(slot, index + 1));
      });
    }
    return entries;
  }

  getTrainEntry({ projectId, epicId }: Target): MergeTrainEntry | undefined {
    const queue = this.trainByProject.get(projectId);
    if (!queue) return undefined;
    const index = queue.findIndex(slot => slot.epicId === epicId);
    return index >= 0 ? this.snapshotSlot(queue[index], index + 1) : undefined;
  }

  private snapshotSlot(slot: TrainSlot, position: number): MergeTrainEntry {
    return {
      projectId: slot.projectId,
      epicId: slot.epicId,
      ...(slot.worktreeId ? { worktreeId: slot.worktreeId } : {}),
      ...(slot.branch ? { branch: slot.branch } : {}),
      ...(slot.baseBranch ? { baseBranch: slot.baseBranch } : {}),
      position,
      phase: slot.phase,
      autoResolveConflicts: slot.autoResolveConflicts,
      ...(slot.sessionId ? { sessionId: slot.sessionId } : {}),
      ...(slot.conflictFiles?.length ? { conflictFiles: [...slot.conflictFiles] } : {}),
      ...(slot.origHead ? { origHead: slot.origHead } : {}),
      enqueuedAt: slot.enqueuedAt,
      updatedAt: slot.updatedAt,
    };
  }

  private updateSlot(
    slot: TrainSlot | undefined,
    patch: Partial<Pick<TrainSlot, "worktreeId" | "branch" | "baseBranch" | "phase" | "sessionId" | "conflictFiles" | "origHead">>,
  ): void {
    if (!slot) return;
    Object.assign(slot, patch);
    slot.updatedAt = new Date().toISOString();
    this.hooks.onTrainChanged?.(slot.projectId);
  }

  // Policies and squash receipts are local events, independent of remote
  // ticket replacement. A recycled short epic ID must not inherit auto-land.
  private context({ projectId, epicId }: Target) {
    const snapshot = this.store.getSnapshot();
    const project = snapshot.projects.find(p => p.id === projectId);
    const epic = snapshot.ticketEpics.find(e => e.projectId === projectId && e.id === epicId);
    if (!project || !epic) throw new Error("找不到项目或母单。");
    const key = `${projectId}:${epicId}:${epic.createdAt}`;
    const last = (type: string) => {
      const row = this.store.db.prepare(
        "SELECT payload_json FROM domain_events WHERE entity_id = ? AND type = ? ORDER BY seq DESC LIMIT 1"
      ).get(key, type);
      return row && JSON.parse(String(row.payload_json));
    };
    const policy: EpicLandPolicy = last("ticket.epic.policy.set")?.policy ?? { ...defaults };
    const previous: EpicDeliveryState | undefined = last("ticket.epic.landed")?.delivery;
    const rebase: RebaseResult | undefined = last("ticket.epic.rebase");
    const pushed: PushedReceipt | undefined = last("ticket.epic.pushed");
    const prEvent: { pullRequest?: EpicPullRequestRecord | null } | undefined = last("ticket.epic.pr");
    const pullRequest: EpicPullRequestRecord | undefined =
      prEvent?.pullRequest && prEvent.pullRequest.state !== "CLOSED" ? prEvent.pullRequest : undefined;
    const remoteVerifyFailed: RemoteVerifyFailure | undefined = last("ticket.epic.git.verify_failed");
    return { snapshot, project, epic, key, policy, previous, rebase, pushed, pullRequest, remoteVerifyFailed };
  }

  setPolicy(cmd: Extract<FlowCommand, { type: "ticket.epic.policy.set" }>) {
    const { key, policy: current } = this.context(cmd);
    if (
      !cmd.policy ||
      typeof cmd.policy !== "object" ||
      Array.isArray(cmd.policy) ||
      Object.keys(cmd.policy).some(
        k => k !== "verifyCommand" && k !== "autoResolveConflicts" && !Object.hasOwn(defaults, k),
      )
    ) {
      throw new Error("无效的母单合入策略。");
    }
    const { mode, ...changes } = cmd.policy;
    const policy = validatePolicy(
      mode === "auto_merge"
        ? { ...current, autoLand: true, mode: "merge", cleanupWorktree: true, ...changes }
        : { ...current, ...changes, mode: mode === undefined ? current.mode : mode },
    );
    this.store.appendEvent("ticket.epic.policy.set", key, { projectId: cmd.projectId, epicId: cmd.epicId, policy });
    return policy;
  }

  inspect(target: Target) {
    const activeTrain = this.getTrainEntry(target);
    if (activeTrain) {
      const { policy, pushed, pullRequest } = this.context(target);
      return Promise.resolve<EpicDeliveryState>(this.withDeliveryReceipts({
        projectId: target.projectId,
        epicId: target.epicId,
        policy,
        status: "blocked",
        reason: describeTrainEntry(activeTrain),
        worktreeId: activeTrain.worktreeId,
        branch: activeTrain.branch,
        baseBranch: activeTrain.baseBranch,
        conflictFiles: activeTrain.conflictFiles ?? [],
        train: activeTrain,
      }, pushed, pullRequest));
    }
    return this.evaluate(target);
  }

  private withDeliveryReceipts(
    state: EpicDeliveryState,
    pushed?: PushedReceipt,
    pullRequest?: EpicPullRequestRecord,
  ): EpicDeliveryState {
    const activePr = pullRequest && pullRequest.state !== "CLOSED" ? pullRequest : undefined;
    return {
      ...state,
      ...(pushed?.delivery ? { gitDelivery: pushed.delivery } : {}),
      ...(activePr ? { pullRequest: activePr } : {}),
    };
  }

  private samePullRequest(a?: EpicPullRequestRecord | null, b?: EpicPullRequestRecord | null): boolean {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return (
      a.number === b.number &&
      a.url === b.url &&
      a.state === b.state &&
      a.title === b.title &&
      Boolean(a.draft) === Boolean(b.draft) &&
      a.headBranch === b.headBranch &&
      a.baseBranch === b.baseBranch &&
      a.headSha === b.headSha
    );
  }

  private persistPullRequest(
    key: string,
    projectId: string,
    epicId: string,
    next: EpicPullRequestRecord | null,
    current?: EpicPullRequestRecord,
  ): void {
    const normalized = next && next.state !== "CLOSED" ? next : null;
    if (this.samePullRequest(normalized, current)) return;
    this.store.appendEvent("ticket.epic.pr", key, {
      projectId,
      epicId,
      pullRequest: normalized,
    });
  }

  private async resolveGithubRepoName(
    cwd: string,
    remoteName?: string,
    remoteUrl?: string,
  ): Promise<string | undefined> {
    if (remoteUrl) {
      const direct = githubRepo(remoteUrl);
      if (direct) return direct;
    }
    if (!remoteName) return undefined;
    try {
      const raw = (await runGit(cwd, ["config", "--get", `remote.${remoteName}.url`])).stdout.trim();
      return githubRepo(raw);
    } catch {
      return undefined;
    }
  }

  private async detectExistingPullRequest(params: {
    repo: string;
    head: string;
    base: string;
    expectedHeadSha?: string;
    key: string;
    projectId: string;
    epicId: string;
    persistedPr?: EpicPullRequestRecord;
    useCache?: boolean;
  }): Promise<{ pullRequest?: EpicPullRequestRecord; error?: string }> {
    const { repo, head, base, expectedHeadSha, key, projectId, epicId, persistedPr, useCache } = params;
    const cacheKey = `${repo}\0${head}\0${base}\0${expectedHeadSha ?? ""}`;
    if (useCache) {
      const cached = this.prLookupCache.get(cacheKey);
      if (cached && Date.now() - cached.checkedAt < PR_LOOKUP_CACHE_TTL_MS) {
        return { pullRequest: cached.pr ?? (persistedPr && persistedPr.headBranch === head && persistedPr.baseBranch === base ? persistedPr : undefined) };
      }
    }
    try {
      const found = await findPullRequestForBranch(this.githubApi, { repo, head, base, expectedHeadSha });
      this.prLookupCache.set(cacheKey, { checkedAt: Date.now(), pr: found });
      if (found && found.state !== "CLOSED") {
        this.persistPullRequest(key, projectId, epicId, found, persistedPr);
        return { pullRequest: found };
      }
      if (persistedPr && persistedPr.headBranch === head && persistedPr.baseBranch === base) {
        this.persistPullRequest(key, projectId, epicId, null, persistedPr);
      }
      return { pullRequest: undefined };
    } catch (error) {
      const preserved =
        persistedPr && persistedPr.headBranch === head && persistedPr.baseBranch === base
          ? persistedPr
          : undefined;
      return { pullRequest: preserved, error: message(error) };
    }
  }

  private async collectEpicCommits(
    cwd: string,
    baseRef?: string,
    headRef?: string,
  ): Promise<EpicPrCommitSummary[]> {
    if (!headRef || headRef === "UNBORN" || headRef === "NONE") return [];
    const args = [
      "--no-optional-locks",
      "log",
      "--no-show-signature",
      "--reverse",
      "--format=%h%x09%s",
      "-n",
      "50",
    ];
    if (baseRef && baseRef !== "UNBORN" && baseRef !== "NONE" && baseRef !== headRef) {
      args.push(`${baseRef}..${headRef}`);
    } else {
      args.push("-n", "10", headRef);
    }
    try {
      const { stdout } = await runGit(cwd, args);
      return stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
          const tab = line.indexOf("\t");
          if (tab < 0) return { subject: line };
          return { sha: line.slice(0, tab).trim(), subject: line.slice(tab + 1).trim() };
        })
        .filter(item => item.subject.length > 0);
    } catch {
      return [];
    }
  }

  getPolicy(target: Target) {
    return validatePolicy(this.context(target).policy);
  }

  // Only the runner can supply an owner. Never accept this exemption from an RPC.
  finishAutoRun(auto: AutoDelivery) {
    const { projectId, epicId } = auto.run;
    const options = auto.verifiedTickets?.size && auto.policy.autoLand ? auto.policy : undefined;
    if (!options) {
      return this.evaluate({ projectId, epicId }, undefined, auto);
    }
    return this.enqueueTrainLanding({ projectId, epicId }, options, auto);
  }

  land({ projectId, epicId, ...options }: Target & LandOptions) {
    return this.enqueueTrainLanding({ projectId, epicId }, options);
  }

  private async enqueueTrainLanding(
    target: Target,
    land: LandOptions,
    auto?: AutoDelivery,
  ): Promise<EpicDeliveryState> {
    const { projectId, epicId } = target;
    let initialPolicy: EpicLandPolicy;
    let initialWorktreeId: string | undefined;
    let initialBranch: string | undefined;
    let initialBaseBranch: string | undefined;
    try {
      const ctx = this.context(target);
      initialPolicy = validatePolicy({
        ...ctx.policy,
        ...(land.mode !== undefined && { mode: land.mode }),
        ...(land.cleanupWorktree !== undefined && { cleanupWorktree: land.cleanupWorktree }),
        ...(land.autoResolveConflicts !== undefined && { autoResolveConflicts: land.autoResolveConflicts }),
      });
      const resolved = this.resolveContextSource(projectId, epicId, ctx.snapshot);
      if (resolved.candidates.length === 1) {
        const src = resolved.candidates[0];
        initialWorktreeId = src.id;
        initialBranch = src.branch;
        initialBaseBranch = src.baseRef?.trim();
      }
    } catch (error) {
      return {
        projectId,
        epicId,
        policy: { ...defaults },
        status: "blocked",
        reason: message(error),
        conflictFiles: [],
      };
    }

    const existing = this.getTrainEntry(target);
    if (existing) {
      return {
        projectId,
        epicId,
        policy: initialPolicy,
        status: "blocked",
        reason: `该母单已在合入列车中：${describeTrainEntry(existing)}。`,
        worktreeId: existing.worktreeId ?? initialWorktreeId,
        branch: existing.branch ?? initialBranch,
        baseBranch: existing.baseBranch ?? initialBaseBranch,
        conflictFiles: existing.conflictFiles ?? [],
        train: existing,
      };
    }

    const linked = linkAbortSignals(auto?.signal, this.closingController.signal);
    const { signal } = linked;

    let queue = this.trainByProject.get(projectId);
    if (!queue) {
      queue = [];
      this.trainByProject.set(projectId, queue);
    }

    let grantTurn!: () => void;
    let cancelTurn!: (error: unknown) => void;
    const turnReady = new Promise<void>((resolve, reject) => {
      grantTurn = resolve;
      cancelTurn = reject;
    });
    const now = new Date().toISOString();
    const slot: TrainSlot = {
      projectId,
      epicId,
      worktreeId: initialWorktreeId,
      branch: initialBranch,
      baseBranch: initialBaseBranch,
      phase: "queued",
      autoResolveConflicts: Boolean(initialPolicy.autoResolveConflicts),
      enqueuedAt: now,
      updatedAt: now,
      turnReady,
      grantTurn,
      cancelTurn,
    };

    const isHead = queue.length === 0;
    queue.push(slot);
    if (isHead) {
      slot.grantTurn();
    }
    this.hooks.onTrainChanged?.(projectId);

    let acquiredTurn = false;
    try {
      if (!isHead) {
        if (signal.aborted) {
          throw signal.reason ?? new Error("合入排队已取消。");
        }
        const onAbort = () => {
          const idx = queue!.indexOf(slot);
          if (idx > 0) {
            queue!.splice(idx, 1);
            this.hooks.onTrainChanged?.(projectId);
            slot.cancelTurn(signal.reason ?? new Error("合入排队已取消。"));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          await slot.turnReady;
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      }
      acquiredTurn = true;
      signal.throwIfAborted();
      this.updateSlot(slot, { phase: "preflight" });
      return await this.evaluate(target, land, auto, slot, signal);
    } catch (error) {
      return {
        projectId,
        epicId,
        policy: initialPolicy,
        status: "blocked",
        reason: message(error),
        worktreeId: slot.worktreeId,
        branch: slot.branch,
        baseBranch: slot.baseBranch,
        conflictFiles: slot.conflictFiles ?? [],
      };
    } finally {
      linked.dispose();
      const currentQueue = this.trainByProject.get(projectId);
      if (currentQueue) {
        const idx = currentQueue.indexOf(slot);
        if (idx >= 0) {
          currentQueue.splice(idx, 1);
        }
        if (currentQueue.length === 0) {
          this.trainByProject.delete(projectId);
        } else if (acquiredTurn && idx === 0) {
          currentQueue[0].grantTurn();
        }
      }
      this.hooks.onTrainChanged?.(projectId);
    }
  }

  async cleanupEpic({
    projectId,
    epicId,
    forceRemoteMerged = false,
  }: Target & { forceRemoteMerged?: boolean }): Promise<EpicDeliveryState> {
    const { snapshot, project, key, policy, previous, pushed, pullRequest } = this.context({ projectId, epicId });
    if (!project.isGitRepo) throw new Error("当前项目不是 Git 仓库。");
    const { run, tickets, ids, checkouts, candidates } = this.resolveContextSource(projectId, epicId, snapshot);
    if (candidates.length > 1) {
      throw new Error("子单分布在多个隔离工作树，无法一键清理。");
    }
    const source = candidates[0];
    if (!source) {
      if (previous?.worktreeId && ids.has(previous.worktreeId)) {
        if (previous.status === "landed" && previous.landedSource === "remote_pr_confirmed") {
          return this.withDeliveryReceipts({ ...previous, policy, cleanedUp: true, cleanupError: undefined }, pushed, pullRequest);
        }
        if (previous.landedCommit && previous.baseBranch &&
            await this.contains(project.repoPath, previous.landedCommit, "refs/heads/" + previous.baseBranch)) {
          return this.withDeliveryReceipts({ ...previous, policy, cleanedUp: true, cleanupError: undefined }, pushed, pullRequest);
        }
      }
      throw new Error("找不到母单关联的可清理隔离工作树。");
    }
    if ((run?.worktreeId === source.id && run.branch && run.branch !== source.branch) ||
        tickets.some(t => t.worktreeId === source.id && t.branch && t.branch !== source.branch) ||
        snapshot.teamTickets.some(t => t.projectId === projectId && t.worktreeId === source.id && t.epicId !== epicId)) {
      throw new Error("母单工作树与单子记录不匹配或被其他母单占用，已保留。");
    }
    if (source.isMainCheckout || !isManagedEpicBranch(source.branch)) {
      throw new Error("仅支持一键归档清理 flow/(feature|bug)-e-* 或 flow/epic-* 隔离工作树与临时分支。");
    }
    if (this.store.listWorktreesForProject(project.id).some(w => w.parentWorktreeId === source.id)) {
      throw new Error("该工作树仍有子工作树依赖，请先清理子工作树。");
    }
    if (typeof this.worktrees.assertManagedPath === "function") {
      try {
        this.worktrees.assertManagedPath(source);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (!(forceRemoteMerged && !existsSync(source.path) && (code === "ENOENT" || code === "ENOTDIR"))) {
          throw error;
        }
      }
    }
    if (this.operations.has(source.id) || this.getTrainEntry({ projectId, epicId }) || run?.status === "running" ||
        (!this.hooks.ensureIdle && this.store.hasRunningTasks(source.id))) {
      throw new Error("母单隔离工作树仍有任务正在进行，请稍后再试。");
    }
    this.hooks.ensureIdle?.(source.id);

    this.operations.add(source.id);
    try {
      const rawBaseBranch = source.baseRef?.trim();
      const base = checkouts.find(w => source.parentWorktreeId ? w.id === source.parentWorktreeId : w.isMainCheckout);
      const mainCheckout = checkouts.find(w => w.isMainCheckout);
      const isValidBranchName = (name?: string): name is string =>
        Boolean(name && !name.startsWith("-") && source.branch !== name && name !== "flow-tickets");
      const resolveTargetRef = async (branchName: string, checkoutFallback?: WorktreeRecord) => {
        if (typeof this.worktrees.deliveryRef === "function") {
          return this.worktrees.deliveryRef(project.repoPath, branchName);
        }
        if (checkoutFallback) {
          return this.worktrees.deliveryCheckout(checkoutFallback);
        }
        throw new Error(`找不到目标分支引用 refs/heads/${branchName}。`);
      };

      let resolvedBaseBranch = rawBaseBranch;
      let target: Pick<Checkout, "head" | "tree" | "commonDir"> | undefined;
      let baseRefFellBack = false;

      if (!forceRemoteMerged) {
        if (!isValidBranchName(rawBaseBranch)) {
          throw new Error(`无效的目标基准分支：${rawBaseBranch || "(空)"}。`);
        }
        target = await resolveTargetRef(rawBaseBranch, base);
      } else {
        if (isValidBranchName(rawBaseBranch)) {
          try {
            target = await resolveTargetRef(rawBaseBranch, base);
          } catch {
            // Missing or deleted baseRef on forceRemoteMerged: fall back to default branch below.
          }
        }
        if (!target) {
          baseRefFellBack = true;
          const fallbackCandidates = [
            project.defaultBranch?.trim(),
            mainCheckout?.branch?.trim(),
          ].filter((b, i, arr): b is string => isValidBranchName(b) && arr.indexOf(b) === i && b !== rawBaseBranch);
          for (const candidate of fallbackCandidates) {
            try {
              target = await resolveTargetRef(
                candidate,
                mainCheckout?.branch === candidate ? mainCheckout : undefined,
              );
              resolvedBaseBranch = candidate;
              break;
            } catch {
              // Try next fallback candidate or skip strict baseRef verification if none exist.
            }
          }
          if (!target && !isValidBranchName(resolvedBaseBranch)) {
            resolvedBaseBranch = fallbackCandidates[0] ?? (project.defaultBranch?.trim() || undefined);
          }
        }
      }

      const resolvedBaseWorktreeId =
        base?.id ?? (resolvedBaseBranch && mainCheckout?.branch === resolvedBaseBranch ? mainCheckout.id : undefined);
      const state: EpicDeliveryState = {
        projectId,
        epicId,
        policy,
        status: "unavailable",
        worktreeId: source.id,
        branch: source.branch,
        ...(resolvedBaseBranch ? { baseBranch: resolvedBaseBranch } : {}),
        ...(resolvedBaseWorktreeId ? { baseWorktreeId: resolvedBaseWorktreeId } : {}),
        ...(target ? { baseCommit: target.head } : {}),
        conflictFiles: [],
      };

      let from: Checkout | undefined;
      let missingOrInvalidWorktree = false;
      try {
        from = await this.worktrees.deliveryCheckout(source);
      } catch (error) {
        if (forceRemoteMerged && await this.isMissingOrInvalidGitWorktree(source)) {
          missingOrInvalidWorktree = true;
        } else {
          throw error;
        }
      }
      if (from) {
        state.headCommit = from.head;
        state.hasUncommittedChanges = from.dirty;
        if (from.dirty) {
          throw new Error("隔离工作树存在未提交的本地改动，已拒绝清理。");
        }
      }

      let landed: EpicDeliveryState | undefined;
      if (!forceRemoteMerged) {
        if (!target || !from) {
          throw new Error("无法校验隔离工作树或目标基准分支状态，已拒绝清理。");
        }
        landed = await this.detectAlreadyLanded(project, source, base, target, from, state, policy, previous);
        if (!landed) {
          throw new Error("母单尚未确认合入目标分支或存在未合入本地改动，已拒绝清理。");
        }
      } else if (target && from && !baseRefFellBack) {
        try {
          landed = await this.detectAlreadyLanded(project, source, base, target, from, state, policy, previous);
        } catch {
          // Explicit remote-PR confirmation bypasses local conflict/divergence checks while
          // still enforcing managed-branch, clean-tree, and exact-HEAD deletion guards.
        }
      }

      const resolvedBaseCommit = landed?.baseCommit ?? target?.head;
      const resolvedLandedCommit = landed?.landedCommit ?? target?.head;
      const resolvedHeadCommit = from?.head ?? (source.baseCommit && source.baseCommit !== "UNBORN" && source.baseCommit !== "NONE" ? source.baseCommit : undefined);
      const delivery: EpicDeliveryState = this.withDeliveryReceipts({
        ...(landed ?? state),
        policy,
        status: "landed",
        worktreeId: source.id,
        branch: source.branch,
        ...(resolvedBaseBranch ? { baseBranch: resolvedBaseBranch } : {}),
        ...(resolvedBaseWorktreeId ? { baseWorktreeId: resolvedBaseWorktreeId } : {}),
        ...(resolvedBaseCommit ? { baseCommit: resolvedBaseCommit } : {}),
        ...(resolvedHeadCommit ? { headCommit: resolvedHeadCommit } : {}),
        hasUncommittedChanges: false,
        ...(resolvedLandedCommit ? { landedCommit: resolvedLandedCommit } : {}),
        landedAt: landed?.landedAt ?? new Date().toISOString(),
        landedSource: landed?.landedSource ?? "remote_pr_confirmed",
        cleanedUp: true,
        cleanupError: undefined,
        reason: landed?.reason ?? (
          missingOrInvalidWorktree
            ? "已确认通过远端 PR 合入，悬空工作树记录与托管分支已强制归档清理（未改动主干代码）。"
            : "已确认通过远端 PR 合入，隔离工作树与托管分支已强制归档清理（未改动主干代码）。"
        ),
      }, pushed, pullRequest);
      let persistedLanded = false;
      const persistLanded = () => {
        if (persistedLanded) return;
        persistedLanded = true;
        this.store.appendEvent("ticket.epic.landed", key, { projectId, epicId, delivery });
      };
      await this.cleanup(project, source, from?.head, {
        requireEpicPrefix: true,
        allowMissingWorktree: forceRemoteMerged,
        onBeforeDeleteWorktree: persistLanded,
      });
      persistLanded();
      return delivery;
    } finally {
      this.operations.delete(source.id);
      this.hooks.refresh?.(source.id);
    }
  }

  private resolveContextSource(
    projectId: string,
    epicId: string,
    snapshot: ReturnType<FlowSqliteStore["getSnapshot"]>,
  ) {
    const run = snapshot.epicAutoRuns?.find(r => r.projectId === projectId && r.epicId === epicId);
    const tickets = snapshot.teamTickets.filter(t => t.projectId === projectId && t.epicId === epicId);
    const ids = new Set([run?.worktreeId, ...tickets.map(t => t.worktreeId)]);
    const checkouts = snapshot.worktrees.filter(w => w.projectId === projectId && w.status !== "archived");
    const candidates = checkouts.filter(w => !w.isMainCheckout && ids.has(w.id));
    return { run, tickets, ids, checkouts, candidates };
  }

  private equivalentLandedState(
    state: EpicDeliveryState,
    targetHead: string,
    landedSource: "squash_equivalent" | "patch_equivalent",
  ): EpicDeliveryState {
    return {
      ...state,
      status: "landed",
      hasUncommittedChanges: false,
      landedCommit: targetHead,
      landedSource,
      cleanedUp: false,
      reason: landedSource === "squash_equivalent"
        ? "Squash/等价改动已合入目标分支，可一键归档清理隔离工作树。"
        : "等价补丁已全部被目标分支吸收（Squash/等价已合入），可一键归档清理隔离工作树。",
    };
  }

  private async hasCommitsForEquivalence(
    source: WorktreeRecord,
    targetHead: string,
    from: Checkout,
  ): Promise<boolean> {
    if (from.dirty || !source.baseCommit || source.baseCommit === "UNBORN" || source.baseCommit === "NONE") {
      return false;
    }
    if (from.head === source.baseCommit || targetHead === source.baseCommit) {
      return false;
    }
    if (typeof this.worktrees.hasCommitsSinceBase !== "function") {
      return false;
    }
    return this.worktrees.hasCommitsSinceBase(source.path, source.baseCommit, from.head, from.tree);
  }

  private async detectAlreadyLanded(
    project: ProjectRecord,
    source: WorktreeRecord,
    base: WorktreeRecord | undefined,
    target: Pick<Checkout, "head" | "tree" | "commonDir">,
    from: Checkout,
    state: EpicDeliveryState,
    policy: EpicLandPolicy,
    previous?: EpicDeliveryState,
  ): Promise<EpicDeliveryState | undefined> {
    if (!from.dirty && previous?.worktreeId === source.id && previous.headCommit === from.head &&
        previous.landedCommit && await this.contains(project.repoPath, previous.landedCommit, target.head)) {
      return { ...previous, policy };
    }
    const hasCommits = await this.hasCommitsForEquivalence(source, target.head, from);
    if (!hasCommits) return undefined;
    if (typeof this.worktrees.arePatchesAbsorbed === "function" &&
        await this.worktrees.arePatchesAbsorbed(source.path, target.head, from.head)) {
      return this.equivalentLandedState(state, target.head, "patch_equivalent");
    }
    try {
      const preview = await this.worktrees.previewDelivery(base ?? { path: project.repoPath }, source, target, from);
      if (preview.tree === target.tree) {
        return this.equivalentLandedState(state, target.head, "squash_equivalent");
      }
    } catch (error) {
      if (error instanceof DeliveryConflictError) {
        throw new Error("隔离工作树与目标分支存在未解决冲突或未合入改动，已拒绝清理。");
      }
      throw error;
    }
    return undefined;
  }

  private async evaluate(
    { projectId, epicId }: Target,
    land?: LandOptions,
    auto?: AutoDelivery,
    slot?: TrainSlot,
    trainSignal?: AbortSignal,
  ): Promise<EpicDeliveryState> {
    const { snapshot, project, epic, key, policy, previous, rebase, pushed, pullRequest } = this.context({ projectId, epicId });
    const effectivePolicy = validatePolicy({
      ...policy,
      ...(land?.mode !== undefined && { mode: land.mode }),
      ...(land?.cleanupWorktree !== undefined && { cleanupWorktree: land.cleanupWorktree }),
      ...(land?.autoResolveConflicts !== undefined && { autoResolveConflicts: land.autoResolveConflicts }),
    });
    const { mode, cleanupWorktree } = effectivePolicy;
    const autoResolveConflicts = Boolean(effectivePolicy.autoResolveConflicts);
    const state: EpicDeliveryState = this.withDeliveryReceipts(
      { projectId, epicId, policy, status: "unavailable", conflictFiles: [] },
      pushed,
      pullRequest,
    );
    if (!project.isGitRepo) return { ...state, reason: "当前项目不是 Git 仓库。" };
    const { run, tickets, ids, checkouts, candidates } = this.resolveContextSource(projectId, epicId, snapshot);
    if (candidates.length > 1) {
      return { ...state, status: "blocked", reason: "子单分布在多个隔离工作树，请先确认交付范围。" };
    }
    const source = candidates[0];
    if (!source) {
      if (previous?.worktreeId && ids.has(previous.worktreeId)) {
        if (previous.status === "landed" && previous.landedSource === "remote_pr_confirmed") {
          return this.withDeliveryReceipts({ ...previous, policy }, pushed, pullRequest);
        }
        if (previous.landedCommit && previous.baseBranch) {
          try {
            if (await this.contains(project.repoPath, previous.landedCommit, "refs/heads/" + previous.baseBranch)) {
              return this.withDeliveryReceipts({ ...previous, policy }, pushed, pullRequest);
            }
          } catch (error) {
            return { ...state, reason: message(error) };
          }
          return { ...state, reason: "基准分支已不再包含上次的合入提交。" };
        }
      }
      return { ...state, reason: "找不到母单关联的本地隔离工作树。" };
    }
    const baseBranch = source.baseRef?.trim();
    state.worktreeId = source.id;
    state.branch = source.branch;
    state.baseBranch = baseBranch;
    this.updateSlot(slot, { worktreeId: source.id, branch: source.branch, baseBranch });
    const base = checkouts.find(w => source.parentWorktreeId ? w.id === source.parentWorktreeId : w.isMainCheckout);
    if (base) state.baseWorktreeId = base.id;
    if (!baseBranch || baseBranch.startsWith("-") || source.branch === baseBranch || baseBranch === "flow-tickets") {
      return { ...state, status: "blocked", reason: `请先确认目标基准分支 ${baseBranch || "(空)"} 有效。` };
    }
    if (land && (!base || base.branch !== baseBranch || base.branch === "flow-tickets")) {
      return { ...state, status: "blocked", reason: `请先确认基准工作区检出的是 ${baseBranch} 分支。` };
    }
    if ((run?.worktreeId === source.id && run.branch && run.branch !== source.branch) ||
        tickets.some(t => t.worktreeId === source.id && t.branch && t.branch !== source.branch) ||
        snapshot.teamTickets.some(t => t.projectId === projectId && t.worktreeId === source.id && t.epicId !== epicId)) {
      return { ...state, status: "blocked", reason: "母单工作树与单子记录不匹配或被其他母单占用。" };
    }

    const lockedIds = land && base ? [base.id, source.id] : [];
    const checkIds = land && base ? [base.id, source.id] : [source.id];
    let acquiredLocks = false;
    try {
      if (auto && source.id !== auto.run.worktreeId) throw new Error("母单隔离工作树已变化。");
      if (auto && land && (!base || !base.isMainCheckout || base.branch !== project.defaultBranch)) {
        throw new Error(`自动合入仅支持项目主工作区的 ${project.defaultBranch} 分支。`);
      }
      const isSameAutoRun = Boolean(
        auto &&
        run &&
        (run === auto.run || (
          run.projectId === auto.run.projectId &&
          run.epicId === auto.run.epicId &&
          run.worktreeId === auto.run.worktreeId &&
          run.updatedAt === auto.run.updatedAt
        )),
      );
      for (const id of checkIds) {
        if (this.operations.has(id) || (run?.status === "running" && !isSameAutoRun) ||
            (!this.hooks.ensureIdle && this.store.hasRunningTasks(id))) {
          throw new Error(land ? "母单或基准工作区仍有任务正在进行，请稍后再试。" : "母单隔离工作树仍有任务正在进行，请稍后再试。");
        }
        this.hooks.ensureIdle?.(id, auto?.run);
      }
      if (land && base) {
        lockedIds.forEach(id => this.operations.add(id));
        acquiredLocks = true;
      }
      if (land && base?.isMainCheckout) {
        const activePreview = snapshot.mainPreviews?.find(p => p.projectId === projectId);
        if (typeof this.worktrees.assertMainCheckoutNotInPreview === "function") {
          await this.worktrees.assertMainCheckoutNotInPreview(base, "合入母单", activePreview);
        } else if (activePreview) {
          throw new Error("主工程正处于临时试玩模式，请先结束试玩并还原原分支后再合入。");
        }
      }

      let targetCheckout: Checkout | undefined;
      let target: Pick<Checkout, "head" | "tree" | "commonDir">;
      if (land && base) {
        targetCheckout = await this.worktrees.deliveryCheckout(base);
        target = targetCheckout;
        state.baseCommit = target.head;
        if (targetCheckout.dirty) {
          return {
            ...state,
            status: "base_dirty",
            reason: `基准工作区 ${base.branch}（${base.path}）有未提交的更改，请先提交、暂存或还原后再合入。`,
          };
        }
      } else if (typeof this.worktrees.deliveryRef === "function") {
        target = await this.worktrees.deliveryRef(project.repoPath, baseBranch);
        state.baseCommit = target.head;
      } else if (base) {
        targetCheckout = await this.worktrees.deliveryCheckout(base);
        target = targetCheckout;
        state.baseCommit = target.head;
      } else {
        throw new Error(`找不到目标分支引用 refs/heads/${baseBranch}。`);
      }

      const from = await this.worktrees.deliveryCheckout(source);
      state.headCommit = from.head;
      state.hasUncommittedChanges = from.dirty;
      // A failed post-rebase check may be retried, but only on the exact
      // rewritten tip derived from the runner's verified child commits.
      const retry = rebase?.worktreeId === source.id && rebase.headCommit === from.head &&
        !!rebase.verifiedHead && rebase.verifiedHead === auto?.run.verifiedHead;
      if (auto && land && (from.dirty || (from.head !== auto.run.verifiedHead && !retry))) {
        throw new Error("隔离工作树已偏离验收时的提交，请先核对新改动。");
      }
      if (!from.dirty && previous?.worktreeId === source.id && previous.headCommit === from.head &&
          previous.landedCommit && await this.contains(project.repoPath, previous.landedCommit, target.head)) {
        return this.withDeliveryReceipts({ ...previous, policy }, pushed, pullRequest);
      }
      const hasCommitsSinceBase = await this.hasCommitsForEquivalence(source, target.head, from);
      if (hasCommitsSinceBase && typeof this.worktrees.arePatchesAbsorbed === "function" &&
          await this.worktrees.arePatchesAbsorbed(source.path, target.head, from.head)) {
        return this.equivalentLandedState(state, target.head, "patch_equivalent");
      }
      // A commit in the middle of a series may conflict even if the two
      // final trees merge cleanly. Keep that evidence across board refreshes.
      if (!land && !from.dirty && rebase?.conflictFiles && rebase.worktreeId === source.id &&
          rebase.headCommit === from.head && rebase.baseCommit === target.head) {
        throw new DeliveryConflictError("变基发生冲突，已中止，请在隔离工作树中解决。", rebase.conflictFiles);
      }

      const verified = auto?.verifiedTickets ?? new Map(tickets.map(t => [t.id, t.updatedAt]));
      const signal = trainSignal ?? auto?.signal ?? this.closingController.signal;
      const beforeMerge = () => {
        signal.throwIfAborted();
        const latest = this.context({ projectId, epicId });
        const current = latest.snapshot.teamTickets.filter(t => t.projectId === projectId && t.epicId === epicId);
        if (
          latest.key !== key ||
          (auto && (
            !latest.policy.autoLand ||
            latest.policy.mode !== mode ||
            latest.policy.cleanupWorktree !== cleanupWorktree ||
            Boolean(latest.policy.autoResolveConflicts) !== Boolean(auto.policy.autoResolveConflicts)
          )) ||
          latest.policy.verifyCommand !== (auto ? auto.policy : policy).verifyCommand ||
          current.length !== verified.size ||
          current.some(t =>
            verified.get(t.id) !== t.updatedAt ||
            (auto && t.status !== "done" && !(t.status === "in_review" && auto.run.completedTicketIds.includes(t.id)))
          )
        ) {
          throw new Error("母单策略或子单状态已变化，请重新核对后合入。");
        }
      };

      const advanced = source.baseCommit !== target.head;
      let preview: { sourceTree: string; tree: string } | undefined;
      let previewConflict: DeliveryConflictError | undefined;
      try {
        preview = await this.worktrees.previewDelivery(base ?? { path: project.repoPath }, source, target, from);
      } catch (error) {
        if (error instanceof DeliveryConflictError && land && base && targetCheckout && autoResolveConflicts) {
          previewConflict = error;
        } else {
          throw error;
        }
      }

      if (preview && preview.tree === target.tree) {
        if (hasCommitsSinceBase) {
          return this.equivalentLandedState(state, target.head, "squash_equivalent");
        }
        return { ...state, status: "no_changes", reason: "没有需要合入的代码变更。" };
      }
      // Keep checking against the original fork on retries. A failed check
      // must not be bypassed just because the base is now an ancestor.
      // However, if the epic branch already contains the rewritten base head
      // (e.g. after syncing main to origin/main and rebasing the epic), allow it.
      if (
        advanced &&
        !await this.contains(source.path, source.baseCommit, target.head) &&
        !await this.contains(source.path, target.head, from.head)
      ) {
        throw new Error("基准分支历史已改写，请先核对母单分叉点。");
      }
      if (!land || !base || !targetCheckout) {
        let detectedPr = pullRequest;
        if (!land && !auto) {
          try {
            const gitPolicy = resolveProjectGitPolicy(project);
            const { selectedRemoteInfo } = await selectProjectRemote(source.path, gitPolicy);
            const ghRepo = await this.resolveGithubRepoName(
              source.path,
              selectedRemoteInfo?.name,
              selectedRemoteInfo?.url,
            );
            if (ghRepo) {
              const prBase = project.defaultBranch || baseBranch;
              const prHead = pushed?.delivery?.branch ?? suggestEpicPrBranch(epicId, gitPolicy, source.branch, prBase);
              if (prHead && prBase && prHead !== prBase) {
                const lookup = await this.detectExistingPullRequest({
                  repo: ghRepo,
                  head: prHead,
                  base: prBase,
                  expectedHeadSha: from.head,
                  key,
                  projectId,
                  epicId,
                  persistedPr: pullRequest,
                  useCache: true,
                });
                detectedPr = lookup.pullRequest;
              }
            }
          } catch {
            // Non-blocking remote PR check during board preflight
          }
        }
        return this.withDeliveryReceipts({ ...state, status: "ready" }, pushed, detectedPr);
      }

      let landFrom = from;
      let landPreview = preview;
      let aiConflictSessionId: string | undefined;
      let preRebased: Checkout | undefined;

      if (previewConflict) {
        if (from.dirty) {
          throw new DeliveryConflictError(
            "隔离工作树存在未提交改动，无法自动变基解冲突，请先提交后再试。",
            previewConflict.files,
          );
        }
        beforeMerge();
        const resolved = await this.rebaseWithAiResolution({
          key,
          project,
          epic,
          tickets,
          base,
          baseBranch,
          source,
          target: targetCheckout,
          current: from,
          policy: effectivePolicy,
          initialConflictFiles: previewConflict.files,
          slot,
          auto,
          beforeMerge,
          signal,
        });
        preRebased = resolved.checkout;
        landFrom = resolved.checkout;
        landPreview = resolved.preview;
        aiConflictSessionId = resolved.sessionId;
        state.headCommit = resolved.checkout.head;
        state.hasUncommittedChanges = false;
        if (landPreview.tree === target.tree) {
          return this.equivalentLandedState(state, target.head, "squash_equivalent");
        }
      } else if (autoResolveConflicts && advanced && !from.dirty) {
        // Run rebase upfront when autoResolveConflicts is enabled so intermediate
        // commit conflicts can also enter the controlled AI conflict resolution + gate loop.
        beforeMerge();
        const resolved = await this.rebaseWithOptionalAi({
          key,
          project,
          epic,
          tickets,
          base,
          baseBranch,
          source,
          target: targetCheckout,
          current: from,
          expectedTree: preview!.tree,
          policy: effectivePolicy,
          slot,
          auto,
          beforeMerge,
          signal,
        });
        preRebased = resolved.checkout;
        landFrom = resolved.checkout;
        landPreview = resolved.preview;
        aiConflictSessionId = resolved.sessionId;
        state.headCommit = resolved.checkout.head;
        state.hasUncommittedChanges = false;
        if (landPreview.tree === target.tree) {
          return this.equivalentLandedState(state, target.head, "squash_equivalent");
        }
      }

      const rebaseAndVerify = preRebased
        ? async () => preRebased!
        : advanced
          ? async (current: Checkout) => {
              state.headCommit = current.head;
              state.hasUncommittedChanges = false;
              this.updateSlot(slot, { phase: "rebasing", origHead: current.head });
              const rebased = await this.rebase(key, source, current, target.head, landPreview!.tree, auto);
              state.headCommit = rebased.head;
              this.updateSlot(slot, { phase: "verifying" });
              const commands = new Set([...tickets.map(t => t.verifyCommand?.trim()), effectivePolicy.verifyCommand?.trim()]);
              for (const command of commands) {
                if (!command) continue;
                beforeMerge();
                const result = await this.runVerifyCommand(source.path, command, signal, 180_000);
                if (!result.ok) {
                  const detail = (result.stderr || result.stdout).trim().slice(-300);
                  throw new Error(`变基后验收失败 (exit ${result.exitCode})，未合入。 ${detail}`.trim());
                }
              }
              return rebased;
            }
          : undefined;

      beforeMerge();
      this.updateSlot(slot, { phase: "landing" });
      const { head, commit } = await this.worktrees.landDelivery(
        base,
        source,
        targetCheckout,
        landFrom,
        landPreview!,
        mode,
        `[${epic.id}] ${epic.title}`,
        { beforeMerge, rebaseAndVerify },
      );
      const delivery: EpicDeliveryState = this.withDeliveryReceipts({
        ...state,
        status: "landed",
        mode,
        headCommit: head,
        hasUncommittedChanges: false,
        landedCommit: commit,
        landedAt: new Date().toISOString(),
        landedSource: "local",
        cleanedUp: false,
        ...(aiConflictSessionId ? { aiConflictSessionId } : {}),
      }, pushed, pullRequest);
      if (cleanupWorktree) {
        this.updateSlot(slot, { phase: "cleanup" });
        try {
          await this.cleanup(project, source, head);
          delivery.cleanedUp = true;
        } catch (error) {
          delivery.cleanupError = `代码已合入，清理未完成。 ${message(error)}`;
        }
      }
      this.store.appendEvent("ticket.epic.landed", key, { projectId, epicId, delivery });
      return delivery;
    } catch (error) {
      if (error instanceof AiRebaseGateError) {
        return {
          ...state,
          status: "conflict",
          headCommit: error.origHead,
          hasUncommittedChanges: false,
          reason: error.message,
          conflictFiles: error.conflictFiles,
          gateId: error.gateId,
          ...(error.sessionId ? { aiConflictSessionId: error.sessionId } : {}),
          rolledBackTo: error.origHead,
        };
      }
      if (error instanceof DeliveryConflictError) {
        return { ...state, status: "conflict", reason: error.message, conflictFiles: error.files };
      }
      return { ...state, status: "blocked", reason: message(error) };
    } finally {
      if (acquiredLocks) {
        for (const id of lockedIds) {
          this.operations.delete(id);
          this.hooks.refresh?.(id);
        }
      }
    }
  }

  private async rebaseWithOptionalAi(params: {
    key: string;
    project: ProjectRecord;
    epic: TicketEpicRecord;
    tickets: TeamTicketRecord[];
    base: WorktreeRecord;
    baseBranch: string;
    source: WorktreeRecord;
    target: Checkout;
    current: Checkout;
    expectedTree: string;
    policy: EpicLandPolicy;
    slot?: TrainSlot;
    auto?: AutoDelivery;
    beforeMerge: () => void;
    signal: AbortSignal;
  }): Promise<{ checkout: Checkout; preview: { sourceTree: string; tree: string }; sessionId?: string }> {
    const { key, source, target, current, expectedTree, policy, tickets, slot, auto, beforeMerge, signal } = params;
    if (await this.contains(source.path, target.head, current.head)) {
      this.updateSlot(slot, { phase: "verifying" });
      const commands = new Set([...tickets.map(t => t.verifyCommand?.trim()), policy.verifyCommand?.trim()]);
      for (const command of commands) {
        if (!command) continue;
        beforeMerge();
        const result = await this.runVerifyCommand(source.path, command, signal, 180_000);
        if (!result.ok) {
          const detail = (result.stderr || result.stdout).trim().slice(-300);
          throw new Error(`变基后验收失败 (exit ${result.exitCode})，未合入。 ${detail}`.trim());
        }
      }
      return { checkout: current, preview: { sourceTree: current.tree, tree: expectedTree } };
    }

    signal.throwIfAborted();
    this.updateSlot(slot, { phase: "rebasing", origHead: current.head });
    let conflictFiles: string[] | undefined;
    try {
      await runGit(source.path, [
        "-c", "rerere.enabled=false", "rebase", "--merge", "--no-update-refs",
        "--no-autostash", "--no-fork-point", target.head,
      ]);
    } catch (error) {
      const dir = join(current.gitDir, "rebase-merge");
      const matches = (name: string, value: string) =>
        existsSync(join(dir, name)) && readFileSync(join(dir, name), "utf8").trim() === value;
      if (!matches("orig-head", current.head) || !matches("head-name", "refs/heads/" + source.branch) ||
          !matches("onto", target.head)) {
        throw error;
      }
      conflictFiles = await runGit(source.path, ["diff", "--name-only", "--diff-filter=U", "-z", "--"])
        .then(({ stdout }) => stdout.split("\0").filter(Boolean), () => []);
      if (!conflictFiles.length) {
        await this.rollbackToOrigHead(source, current.head, current.gitDir);
        throw error;
      }
    }

    if (conflictFiles) {
      return this.completeAiConflictResolution({
        ...params,
        origHead: current.head,
        conflictFiles,
      });
    }

    const updated = await this.worktrees.deliveryCheckout(source);
    if (updated.dirty || updated.commonDir !== current.commonDir || updated.tree !== expectedTree ||
        !await this.contains(source.path, target.head, updated.head)) {
      throw new Error("变基结果与预检不一致，请在隔离工作树中核对。");
    }
    this.store.appendEvent("ticket.epic.rebase", key, {
      worktreeId: source.id,
      baseCommit: target.head,
      headCommit: updated.head,
      origHead: current.head,
      verifiedHead: auto?.run.verifiedHead,
    });
    this.updateSlot(slot, { phase: "verifying" });
    const commands = new Set([...tickets.map(t => t.verifyCommand?.trim()), policy.verifyCommand?.trim()]);
    for (const command of commands) {
      if (!command) continue;
      beforeMerge();
      const result = await this.runVerifyCommand(source.path, command, signal, 180_000);
      if (!result.ok) {
        const detail = (result.stderr || result.stdout).trim().slice(-300);
        throw new Error(`变基后验收失败 (exit ${result.exitCode})，未合入。 ${detail}`.trim());
      }
    }
    return { checkout: updated, preview: { sourceTree: updated.tree, tree: expectedTree } };
  }

  private async rebaseWithAiResolution(params: {
    key: string;
    project: ProjectRecord;
    epic: TicketEpicRecord;
    tickets: TeamTicketRecord[];
    base: WorktreeRecord;
    baseBranch: string;
    source: WorktreeRecord;
    target: Checkout;
    current: Checkout;
    policy: EpicLandPolicy;
    initialConflictFiles: string[];
    slot?: TrainSlot;
    auto?: AutoDelivery;
    beforeMerge: () => void;
    signal: AbortSignal;
  }): Promise<{ checkout: Checkout; preview: { sourceTree: string; tree: string }; sessionId?: string }> {
    const { source, target, current, initialConflictFiles, slot, signal } = params;
    const origHead = current.head;
    signal.throwIfAborted();
    this.updateSlot(slot, { phase: "rebasing", origHead, conflictFiles: initialConflictFiles });

    let rebaseConflicted = false;
    let conflictFiles = [...initialConflictFiles];
    try {
      await runGit(source.path, [
        "-c", "rerere.enabled=false", "rebase", "--merge", "--no-update-refs",
        "--no-autostash", "--no-fork-point", target.head,
      ]);
    } catch (error) {
      const dir = join(current.gitDir, "rebase-merge");
      const matches = (name: string, value: string) =>
        existsSync(join(dir, name)) && readFileSync(join(dir, name), "utf8").trim() === value;
      if (!matches("orig-head", origHead) || !matches("head-name", "refs/heads/" + source.branch) ||
          !matches("onto", target.head)) {
        await this.rollbackToOrigHead(source, origHead, current.gitDir);
        throw error;
      }
      rebaseConflicted = true;
      const detected = await runGit(source.path, ["diff", "--name-only", "--diff-filter=U", "-z", "--"])
        .then(({ stdout }) => stdout.split("\0").filter(Boolean), () => []);
      if (detected.length) conflictFiles = detected;
    }

    if (!rebaseConflicted) {
      // Git rebase resolved cleanly despite merge-tree conflict (e.g. redundant commit dropped).
      // Still enforce all post-rebase verification gates before landing.
      return this.verifyRebasedAndPreview({
        ...params,
        origHead,
        conflictFiles,
        aiSessionId: undefined,
      });
    }

    return this.completeAiConflictResolution({
      ...params,
      origHead,
      conflictFiles,
    });
  }

  private resolveAiConflictAgent(tickets: TeamTicketRecord[]): {
    providerId: AgentProviderId;
    model?: string;
    effort?: string;
    fast?: boolean;
    policy: ReturnType<typeof resolveIsolatedAutoPolicy>;
    allowIsolatedFullAccess: boolean;
  } {
    const adapters = this.hooks.adapters;
    if (!adapters) {
      throw new Error("当前服务未配置 AI 适配器，无法自动变基解冲突");
    }
    const settings = adapters.settings.settings;
    const available = adapters.settings.agents.filter(a => canLaunch(a, "chat"));
    const ticketSpec = [...tickets].reverse().find(t => t.agentSpec?.providerId)?.agentSpec;
    const targetProvider = ticketSpec?.providerId;
    let providerId: AgentProviderId;
    let providerMatched: boolean;
    if (targetProvider && available.some(a => a.providerId === targetProvider)) {
      providerId = targetProvider;
      providerMatched = true;
    } else {
      const chosen = chooseAgent(available, settings.preferred, "chat");
      if (!chosen) {
        throw new Error("没有可用于自动变基解冲突的聊天智能体，请先在设置中启用");
      }
      providerId = chosen.providerId;
      providerMatched = !targetProvider;
    }
    const policy = resolveIsolatedAutoPolicy(settings, providerId);
    const defaultPolicy = agentPolicy(settings, providerId, "chat");
    const allowIsolatedFullAccess =
      policy === "full-access" &&
      (defaultPolicy === "full-access" || Boolean(settings.isolatedAutoFullAccess));
    return {
      providerId,
      model: providerMatched ? ticketSpec?.model : undefined,
      effort: providerMatched ? ticketSpec?.effort : undefined,
      fast: providerId === "codex" && providerMatched ? ticketSpec?.fast : undefined,
      policy,
      allowIsolatedFullAccess,
    };
  }

  private async collectBaseCommitSummary(source: WorktreeRecord, origHead: string, baseCommit: string): Promise<string> {
    let rangeBase = source.baseCommit;
    try {
      const mb = await runGit(source.path, ["--no-optional-locks", "merge-base", origHead, baseCommit]);
      if (mb.stdout.trim()) rangeBase = mb.stdout.trim();
    } catch {
      // Fall back to recorded baseCommit
    }
    try {
      const range = rangeBase && rangeBase !== "UNBORN" && rangeBase !== "NONE"
        ? `${rangeBase}..${baseCommit}`
        : baseCommit;
      const log = await runGit(source.path, [
        "--no-optional-locks",
        "log",
        "--oneline",
        "--no-decorate",
        "-n",
        "30",
        range,
      ]);
      const text = log.stdout.trim();
      return text ? text.slice(0, 4000) : "(未能获取新增提交摘要)";
    } catch {
      return "(未能获取新增提交摘要)";
    }
  }

  private buildAiConflictPrompt(params: {
    epic: TicketEpicRecord;
    tickets: TeamTicketRecord[];
    base: WorktreeRecord;
    baseBranch: string;
    baseCommit: string;
    source: WorktreeRecord;
    origHead: string;
    conflictFiles: string[];
    baseSummary: string;
    verifyCommands: string[];
  }): string {
    const {
      epic,
      tickets,
      base,
      baseBranch,
      baseCommit,
      source,
      origHead,
      conflictFiles,
      baseSummary,
      verifyCommands,
    } = params;
    const ticketLines = tickets.length
      ? tickets.map(t => {
          const paths = t.targetPaths?.length ? `（涉及：${t.targetPaths.join("、")}）` : "";
          return `- [${t.id} · ${t.priority}] ${t.title}：${t.useCase}${paths}`;
        })
      : ["- (无子单明细)"];

    return [
      `[${epic.id} · AI 合入列车受控变基解冲突（仅限 1 轮）]`,
      `当前隔离工作树（分支 ${source.branch}，原提交 origHead=${origHead}）正在向最新基准分支 ${baseBranch}（${baseCommit}）执行变基并遇到文本冲突。`,
      "",
      `## 母单与子单意图`,
      `母单：${epic.id} · ${epic.title}${epic.summary ? `（${epic.summary}）` : ""}`,
      ...ticketLines,
      "",
      `## 基准分支 ${baseBranch} 新增提交摘要`,
      baseSummary,
      "",
      `## 冲突文件清单`,
      ...conflictFiles.map(file => `- ${file}`),
      "",
      `## 执行要求与红线约束`,
      `1. 仅允许在当前隔离工作树（${source.path}，分支 ${source.branch}）内处理冲突，严禁触碰主工作区（${base.path}）。`,
      `2. 严禁执行 git push、严禁切换或修改其他分支、严禁手动合入基准分支 ${baseBranch}。`,
      `3. 结合基准新增提交摘要与母单子单意图，逐个语义化解决冲突文件，保留双方有效改动，彻底清除所有冲突标记（<<<<<<< / ======= / >>>>>>>）。`,
      `4. 解决后执行 git add <file> 与 GIT_EDITOR=true git rebase --continue；若后续提交继续冲突，请在同轮内全部解决直至完全退出 rebase 中间态。`,
      `5. 结束前务必确保工作树 clean（无未提交或残留临时文件）、已包含最新基准提交 ${baseCommit}，并可通过门禁验收命令：${verifyCommands.join(" && ")}。`,
      `6. 本任务仅允许 1 轮受控回合：若无法确认语义或无法安全通过门禁，请直接说明原因并结束本轮，Flow 宿主机将自动无损回滚至 origHead（${origHead}）并转人工决策。`,
    ].join("\n");
  }

  private async completeAiConflictResolution(params: {
    key: string;
    project: ProjectRecord;
    epic: TicketEpicRecord;
    tickets: TeamTicketRecord[];
    base: WorktreeRecord;
    baseBranch: string;
    source: WorktreeRecord;
    target: Checkout;
    current: Checkout;
    policy: EpicLandPolicy;
    origHead: string;
    conflictFiles: string[];
    slot?: TrainSlot;
    auto?: AutoDelivery;
    beforeMerge: () => void;
    signal: AbortSignal;
  }): Promise<{ checkout: Checkout; preview: { sourceTree: string; tree: string }; sessionId?: string }> {
    const {
      key,
      epic,
      tickets,
      base,
      baseBranch,
      source,
      target,
      current,
      policy,
      origHead,
      conflictFiles,
      slot,
      signal,
    } = params;
    const sessions = this.hooks.sessions;
    let aiSessionId: string | undefined;

    const failAndRollback = async (failureReason: string): Promise<never> => {
      await this.rollbackToOrigHead(source, origHead, current.gitDir);
      this.store.appendEvent("ticket.epic.rebase", key, {
        worktreeId: source.id,
        baseCommit: target.head,
        headCommit: origHead,
        origHead,
        conflictFiles,
        aiAttempted: true,
        ...(aiSessionId ? { aiSessionId } : {}),
        rolledBack: true,
        failureReason,
      });
      const fallbackSessionId =
        aiSessionId ??
        [...tickets].reverse().find(t => t.sessionId)?.sessionId ??
        params.auto?.run.activeSessionId ??
        source.id;
      const gateId = this.createRollbackDecisionGate({
        projectId: epic.projectId,
        epicId: epic.id,
        branch: source.branch,
        baseBranch,
        origHead,
        baseCommit: target.head,
        conflictFiles,
        sourceId: fallbackSessionId,
        failureReason,
      });
      throw new AiRebaseGateError(
        `AI 变基解冲突门禁未通过（${failureReason}），已无损回滚至 ${origHead.slice(0, 8)} 并生成人工决策门禁。`,
        conflictFiles,
        origHead,
        gateId,
        aiSessionId,
      );
    };

    if (!sessions || !this.hooks.adapters) {
      return failAndRollback("当前服务未配置 AI 会话执行器");
    }

    let agentConfig: ReturnType<EpicDeliveryService["resolveAiConflictAgent"]>;
    try {
      agentConfig = this.resolveAiConflictAgent(tickets);
    } catch (error) {
      return failAndRollback(message(error));
    }

    const verifyCommands = resolveAiRebaseVerifyCommands(policy, tickets);
    const baseSummary = await this.collectBaseCommitSummary(source, origHead, target.head);
    const prompt = this.buildAiConflictPrompt({
      epic,
      tickets,
      base,
      baseBranch,
      baseCommit: target.head,
      source,
      origHead,
      conflictFiles,
      baseSummary,
      verifyCommands,
    });

    try {
      const created = await sessions.createSession({
        worktreeId: source.id,
        providerId: agentConfig.providerId,
        title: `[${epic.id}] AI 变基解冲突 (${source.branch} → ${baseBranch})`,
        model: agentConfig.model,
        effort: agentConfig.effort,
        ...(agentConfig.fast !== undefined ? { fast: agentConfig.fast } : {}),
        policy: agentConfig.policy,
        confirmFullAccess: agentConfig.allowIsolatedFullAccess,
        surface: "chat",
      });
      aiSessionId = created.session.id;
      this.updateSlot(slot, {
        phase: "ai_resolving",
        sessionId: aiSessionId,
        conflictFiles,
        origHead,
      });

      // Temporarily exempt source.id from gitOperations only during synchronous sendMessage admission
      // so AgentSessionService.assertAgentStart passes while base.id remains strictly locked.
      this.operations.delete(source.id);
      try {
        await sessions.sendMessage(aiSessionId, prompt);
      } finally {
        this.operations.add(source.id);
      }

      const finishedSession = await sessions.waitForTurnIdle(aiSessionId, signal);
      if (signal.aborted) {
        sessions.abortTurn(aiSessionId);
        await sessions.waitForTurnIdle(aiSessionId);
        await this.rollbackToOrigHead(source, origHead, current.gitDir);
        throw signal.reason ?? new Error("AI 变基解冲突已中止，隔离工作树已无损回滚。");
      }

      const messages = sessions.listMessages(aiSessionId);
      const lastAssistant = [...messages].reverse().find(m => m.role === "assistant");
      const pendingApproval = (this.store.getSnapshot().agentApprovals ?? []).find(
        a => a.sessionId === aiSessionId,
      );
      if (
        !finishedSession ||
        finishedSession.status === "error" ||
        pendingApproval ||
        !lastAssistant ||
        lastAssistant.status !== "completed"
      ) {
        const errDetail =
          finishedSession?.lastError ||
          (pendingApproval ? `等待人工审批：${pendingApproval.title}` : undefined) ||
          "AI 变基解冲突回合未正常完成";
        return failAndRollback(errDetail);
      }
    } catch (error) {
      if (error instanceof AiRebaseGateError) throw error;
      if (signal.aborted) {
        await this.rollbackToOrigHead(source, origHead, current.gitDir);
        throw error;
      }
      return failAndRollback(message(error));
    }

    return this.verifyRebasedAndPreview({
      ...params,
      origHead,
      conflictFiles,
      aiSessionId,
    });
  }

  private async verifyRebasedAndPreview(params: {
    key: string;
    project: ProjectRecord;
    epic: TicketEpicRecord;
    tickets: TeamTicketRecord[];
    base: WorktreeRecord;
    baseBranch: string;
    source: WorktreeRecord;
    target: Checkout;
    current: Checkout;
    policy: EpicLandPolicy;
    origHead: string;
    conflictFiles: string[];
    aiSessionId?: string;
    slot?: TrainSlot;
    auto?: AutoDelivery;
    beforeMerge: () => void;
    signal: AbortSignal;
  }): Promise<{ checkout: Checkout; preview: { sourceTree: string; tree: string }; sessionId?: string }> {
    const {
      key,
      epic,
      tickets,
      base,
      baseBranch,
      source,
      target,
      current,
      policy,
      origHead,
      conflictFiles,
      aiSessionId,
      slot,
      auto,
      beforeMerge,
      signal,
    } = params;

    this.updateSlot(slot, { phase: "verifying" });

    const failAndRollback = async (failureReason: string): Promise<never> => {
      await this.rollbackToOrigHead(source, origHead, current.gitDir);
      this.store.appendEvent("ticket.epic.rebase", key, {
        worktreeId: source.id,
        baseCommit: target.head,
        headCommit: origHead,
        origHead,
        conflictFiles,
        aiAttempted: true,
        ...(aiSessionId ? { aiSessionId } : {}),
        rolledBack: true,
        failureReason,
      });
      const fallbackSessionId =
        aiSessionId ??
        [...tickets].reverse().find(t => t.sessionId)?.sessionId ??
        auto?.run.activeSessionId ??
        source.id;
      const gateId = this.createRollbackDecisionGate({
        projectId: epic.projectId,
        epicId: epic.id,
        branch: source.branch,
        baseBranch,
        origHead,
        baseCommit: target.head,
        conflictFiles,
        sourceId: fallbackSessionId,
        failureReason,
      });
      throw new AiRebaseGateError(
        `AI 变基解冲突门禁未通过（${failureReason}），已无损回滚至 ${origHead.slice(0, 8)} 并生成人工决策门禁。`,
        conflictFiles,
        origHead,
        gateId,
        aiSessionId,
      );
    };

    try {
      // Gate 1: Verify main/base checkout was never touched during AI resolution
      const baseAfter = await this.worktrees.deliveryCheckout(base);
      if (baseAfter.dirty || baseAfter.head !== target.head || baseAfter.tree !== target.tree) {
        return failAndRollback("基准工作区在解冲突期间发生了意外改动");
      }

      // Gate 2: Must have completely exited rebase / merge intermediate state
      const activeMarker = REBASE_AND_MERGE_MARKERS.find(marker => existsSync(join(current.gitDir, marker)));
      if (activeMarker) {
        return failAndRollback(`仍处于未完成的 Git 中间态 (${activeMarker})`);
      }

      // Gate 3: Worktree must be on source.branch and completely clean
      let rebased: Checkout;
      try {
        rebased = await this.worktrees.deliveryCheckout(source);
      } catch (error) {
        return failAndRollback(`隔离工作树状态异常：${message(error)}`);
      }
      if (rebased.dirty) {
        return failAndRollback("隔离工作树存在未提交或未清理改动，不满足 clean 门禁");
      }
      if (rebased.commonDir !== current.commonDir) {
        return failAndRollback("隔离工作树仓库上下文发生异常变化");
      }

      // Gate 4: git diff --check must report zero leftover conflict markers
      for (const args of [
        ["-c", DIFF_CHECK_WHITESPACE_CONFIG, "diff", "--check"],
        ["-c", DIFF_CHECK_WHITESPACE_CONFIG, "diff", "--check", `${target.head}..HEAD`],
      ]) {
        try {
          await runGit(source.path, args);
        } catch (error) {
          const out = (error as { stdout?: string; stderr?: string });
          const detail = (out.stdout || out.stderr || message(error)).trim().slice(0, 240);
          return failAndRollback(`git diff --check 检测到残留冲突标记${detail ? `: ${detail}` : ""}`);
        }
      }

      // Gate 5: Rebased branch must contain the latest base commit
      if (!await this.contains(source.path, target.head, rebased.head)) {
        return failAndRollback(`变基结果未包含最新基准提交 ${target.head.slice(0, 8)}`);
      }

      // Gate 6: Mandatory verification commands (default: npm run typecheck)
      const verifyCommands = resolveAiRebaseVerifyCommands(policy, tickets);
      for (const command of verifyCommands) {
        beforeMerge();
        const result = await this.runVerifyCommand(source.path, command, signal, 180_000);
        if (signal.aborted) {
          await this.rollbackToOrigHead(source, origHead, current.gitDir);
          throw signal.reason ?? new Error("门禁校验已中止，隔离工作树已无损回滚。");
        }
        if (!result.ok) {
          const detail = (result.stderr || result.stdout).trim().slice(-300);
          return failAndRollback(`验收命令失败 (${command}, exit ${result.exitCode})${detail ? `: ${detail}` : ""}`);
        }
      }

      // Post-verify immutability & cleanliness check
      const afterVerify = await this.worktrees.deliveryCheckout(source);
      if (afterVerify.dirty || afterVerify.head !== rebased.head || afterVerify.tree !== rebased.tree) {
        return failAndRollback("门禁验收期间工作树产生了未预期改动");
      }

      const freshPreview = await this.worktrees.previewDelivery(base, source, target, rebased);
      this.store.appendEvent("ticket.epic.rebase", key, {
        worktreeId: source.id,
        baseCommit: target.head,
        headCommit: rebased.head,
        origHead,
        aiResolved: Boolean(aiSessionId),
        ...(aiSessionId ? { aiSessionId } : {}),
        verifiedHead: auto?.run.verifiedHead,
      });
      return { checkout: rebased, preview: freshPreview, sessionId: aiSessionId };
    } catch (error) {
      if (error instanceof AiRebaseGateError) throw error;
      if (signal.aborted) {
        await this.rollbackToOrigHead(source, origHead, current.gitDir);
        throw error;
      }
      return failAndRollback(message(error));
    }
  }

  private async rollbackToOrigHead(source: WorktreeRecord, origHead: string, gitDir: string): Promise<void> {
    try {
      if (existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))) {
        try {
          await runGit(source.path, ["rebase", "--abort"]);
        } catch {
          // If abort fails on a broken state, clear leftover rebase metadata before hard checkout to origHead.
          for (const dir of ["rebase-merge", "rebase-apply"]) {
            const full = join(gitDir, dir);
            if (existsSync(full)) rmSync(full, { recursive: true, force: true });
          }
        }
      }
      if (existsSync(join(gitDir, "MERGE_HEAD"))) {
        try {
          await runGit(source.path, ["merge", "--abort"]);
        } catch {
          // Proceed to checkout -f -B below
        }
      }
      await runGit(source.path, ["checkout", "-f", "-B", source.branch, origHead]);
      await runGit(source.path, ["clean", "-fd"]);
    } finally {
      this.hooks.refresh?.(source.id);
    }
  }

  private createRollbackDecisionGate(params: {
    projectId: string;
    epicId: string;
    branch: string;
    baseBranch: string;
    origHead: string;
    baseCommit: string;
    conflictFiles: string[];
    sourceId: string;
    failureReason: string;
  }): string {
    const title = `${params.epicId} · AI 变基解冲突门禁未通过，已无损回滚`;
    const existing = this.store.getSnapshot().decisionGates.find(
      g =>
        g.projectId === params.projectId &&
        g.sourceType === "session" &&
        g.sourceId === params.sourceId &&
        g.title === title &&
        g.status === "needs_you",
    );
    if (existing) return existing.id;

    const gateId = randomUUID();
    this.store.insertDecisionGate({
      id: gateId,
      projectId: params.projectId,
      sourceType: "session",
      sourceId: params.sourceId,
      title,
      question: `${params.failureReason}。隔离工作树 ${params.branch} 已无损回滚至 ${params.origHead.slice(0, 8)}，请人工处理冲突或确认后重试。`,
      evidenceSummary: [
        `${params.branch} → ${params.baseBranch}`,
        `origHead: ${params.origHead}`,
        `baseCommit: ${params.baseCommit}`,
        ...params.conflictFiles,
      ]
        .filter(Boolean)
        .join("\n"),
      options: [
        { id: "manual", label: "我来处理", recommended: true },
        { id: "defer", label: "暂缓处理" },
      ],
      status: "needs_you",
      createdAt: new Date().toISOString(),
    });
    return gateId;
  }

  private async rebase(key: string, source: WorktreeRecord, current: Checkout, baseCommit: string,
    expectedTree: string, auto?: AutoDelivery) {
    if (await this.contains(source.path, baseCommit, current.head)) return current;
    auto?.signal.throwIfAborted();
    const record = { worktreeId: source.id, baseCommit, headCommit: current.head };
    try {
      // Pin the inspected commit. In particular, never let rebase.updateRefs
      // rewrite another epic's branch or auto-stash edits arriving mid-flight.
      await runGit(source.path, ["-c", "rerere.enabled=false", "rebase", "--merge", "--no-update-refs",
        "--no-autostash", "--no-fork-point", baseCommit]);
    } catch (error) {
      const dir = join(current.gitDir, "rebase-merge");
      const matches = (name: string, value: string) =>
        existsSync(join(dir, name)) && readFileSync(join(dir, name), "utf8").trim() === value;
      if (!matches("orig-head", current.head) || !matches("head-name", "refs/heads/" + source.branch) ||
          !matches("onto", baseCommit)) throw error;
      const conflictFiles = await runGit(source.path, ["diff", "--name-only", "--diff-filter=U", "-z", "--"])
        .then(({ stdout }) => stdout.split("\0").filter(Boolean), () => []);
      try {
        await runGit(source.path, ["rebase", "--abort"]);
      } catch {
        throw new DeliveryConflictError("变基无法自动中止，已保留隔离工作树现场，请手动处理。", conflictFiles);
      }
      if (!conflictFiles.length) throw error;
      this.store.appendEvent("ticket.epic.rebase", key, { ...record, conflictFiles });
      throw new DeliveryConflictError("变基发生冲突，已中止，请在隔离工作树中解决。", conflictFiles);
    }
    const updated = await this.worktrees.deliveryCheckout(source);
    if (updated.dirty || updated.commonDir !== current.commonDir || updated.tree !== expectedTree ||
        !await this.contains(source.path, baseCommit, updated.head)) {
      throw new Error("变基结果与预检不一致，请在隔离工作树中核对。");
    }
    this.store.appendEvent("ticket.epic.rebase", key, {
      ...record, headCommit: updated.head, verifiedHead: auto?.run.verifiedHead,
    });
    return updated;
  }

  private async contains(path: string, commit: string, base: string) {
    try {
      await runGit(path, ["merge-base", "--is-ancestor", commit, base]);
      return true;
    } catch (error) {
      if ((error as { code?: number }).code === 1) return false;
      throw error;
    }
  }

  private async isMissingOrInvalidGitWorktree(source: WorktreeRecord): Promise<boolean> {
    if (!existsSync(source.path)) return true;
    try {
      if (!statSync(source.path).isDirectory()) return true;
    } catch {
      return true;
    }
    if (!existsSync(join(source.path, ".git"))) return true;
    try {
      const { stdout } = await runGit(source.path, [
        "--no-optional-locks",
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
      ]);
      const top = stdout.trim();
      if (!top) return true;
      return realpathSync.native(top) !== realpathSync.native(source.path);
    } catch {
      return true;
    }
  }

  private async deleteDanglingManagedBranch(project: ProjectRecord, source: WorktreeRecord): Promise<void> {
    if (source.isMainCheckout || !isManagedEpicBranch(source.branch)) return;
    const ref = `refs/heads/${source.branch}`;
    let branchHead = "";
    try {
      const verified = await runGit(project.repoPath, ["--no-optional-locks", "show-ref", "--verify", "--", ref]);
      branchHead = verified.stdout.trim().split(/\s+/)[0] ?? "";
    } catch {
      return;
    }
    if (!branchHead) return;
    try {
      if (typeof this.worktrees.deleteLandedBranch === "function") {
        await this.worktrees.deleteLandedBranch(project, source, branchHead);
      } else {
        await runGit(project.repoPath, ["update-ref", "--no-deref", "-d", ref, branchHead]);
      }
    } catch {
      // Best-effort branch cleanup for dangling worktree records.
    }
  }

  private async cleanup(
    project: ProjectRecord,
    source: WorktreeRecord,
    head?: string,
    options?: {
      requireEpicPrefix?: boolean;
      allowMissingWorktree?: boolean;
      onBeforeDeleteWorktree?: () => void;
    },
  ) {
    const branchAllowed = options?.requireEpicPrefix
      ? isManagedEpicBranch(source.branch)
      : source.branch.startsWith("flow/");
    if (!branchAllowed || this.store.listWorktreesForProject(project.id)
      .some(w => w.parentWorktreeId === source.id)) {
      throw new Error(options?.requireEpicPrefix
        ? "工作树不是 flow/(feature|bug)-e-* 或 flow/epic-* 临时工作树或仍有子工作树。"
        : "工作树不是临时工作树或仍有子工作树。");
    }
    await this.store.composition.whileRemoving(source.id, async () => {
      await this.hooks.beforeCleanup?.(source.id);

      let dangling = false;
      if (head) {
        let latest: Checkout | undefined;
        try {
          latest = await this.worktrees.deliveryCheckout(source);
        } catch (error) {
          if (options?.allowMissingWorktree && await this.isMissingOrInvalidGitWorktree(source)) {
            dangling = true;
          } else {
            throw error;
          }
        }
        if (latest) {
          if (latest.dirty || latest.head !== head) throw new Error("隔离工作树已有新改动，已保留。");
          await this.worktrees.removeIsolatedWorktree(project, source);
          options?.onBeforeDeleteWorktree?.();
          this.store.deleteWorktree(source.id);
          await this.worktrees.deleteLandedBranch(project, source, head);
          return;
        }
      } else if (options?.allowMissingWorktree) {
        dangling = true;
      } else {
        throw new Error("隔离工作树提交信息缺失，已保留。");
      }

      if (dangling) {
        await runGit(project.repoPath, ["worktree", "prune"]).catch(() => {});
        options?.onBeforeDeleteWorktree?.();
        this.store.deleteWorktree(source.id);
        await this.deleteDanglingManagedBranch(project, source);
      }
    });
  }

  async inspectGitPush(options: InspectEpicGitOptions): Promise<EpicGitStatusSnapshot> {
    return (await this.inspectGitPushInternal(options)).snapshot;
  }

  private async inspectGitPushInternal(options: InspectEpicGitOptions): Promise<{
    snapshot: EpicGitStatusSnapshot;
    project: ProjectRecord;
    key: string;
    source?: WorktreeRecord;
    sourceCheckout?: Checkout;
    mainWorktree?: WorktreeRecord;
    landedBaseBranch?: string;
    landedDelivery?: EpicDeliveryState;
    selectedRemoteUrl?: string;
    githubRepoName?: string;
    persistedPr?: EpicPullRequestRecord;
    remoteVerifyFailed?: RemoteVerifyFailure;
  }> {
    const { projectId, epicId } = options;
    const { snapshot, project, epic, key, policy, previous, pushed, pullRequest, remoteVerifyFailed } = this.context({ projectId, epicId });
    if (!project.isGitRepo) {
      throw new Error("普通文件夹项目不支持 Git 上传。");
    }

    const gitPolicy = resolveProjectGitPolicy(project);
    const defaultBranch = project.defaultBranch || "main";
    const { run, tickets, ids, checkouts, candidates } = this.resolveContextSource(projectId, epicId, snapshot);
    const mainWorktree = checkouts.find(w => w.isMainCheckout);
    const verifyCommands = [
      ...new Set(
        [...tickets.map(t => t.verifyCommand?.trim()), policy.verifyCommand?.trim()].filter((v): v is string => Boolean(v))
      ),
    ];

    const latestDelivery = pushed?.delivery;

    if (candidates.length > 1) {
      return {
        snapshot: {
          projectId,
          epicId,
          revision: computeRevision(["blocked", "multiple-worktrees"]),
          strategy: gitPolicy.uploadMode === "direct_main" ? "direct_main" : "worktree_pr",
          policy: gitPolicy,
          defaultBranch,
          remotes: [],
          targetBranch: defaultBranch,
          needsRebase: false,
          hasUncommittedChanges: false,
          ahead: 0,
          behind: 0,
          remoteBranchExists: false,
          verifyCommands,
          conflictFiles: [],
          ...(latestDelivery ? { latestDelivery } : {}),
          upToDateWithDelivery: false,
          canPush: false,
          blockReason: "子单分布在多个隔离工作树，请先确认交付范围。",
        },
        project,
        key,
        mainWorktree,
      };
    }

    const source = candidates[0];
    let sourceCheckout: Checkout | undefined;
    let sourceConflictFiles: string[] = [];
    let sourceError: string | undefined;

    if (source) {
      if (
        (run?.worktreeId === source.id && run.branch && run.branch !== source.branch) ||
        tickets.some(t => t.worktreeId === source.id && t.branch && t.branch !== source.branch) ||
        snapshot.teamTickets.some(t => t.projectId === projectId && t.worktreeId === source.id && t.epicId !== epicId)
      ) {
        sourceError = "母单工作树与单子记录不匹配或被其他母单占用。";
      } else {
        try {
          sourceCheckout = await this.worktrees.deliveryCheckout(source);
        } catch (error) {
          if (error instanceof DeliveryConflictError) {
            sourceConflictFiles = error.files;
            sourceError = error.message;
          } else {
            sourceError = message(error);
          }
        }
      }
    }

    // Determine whether this epic is already landed locally (with landedCommit still on its base branch).
    let landedDelivery: EpicDeliveryState | undefined;
    if (previous?.landedCommit && previous.baseBranch && previous.worktreeId && ids.has(previous.worktreeId)) {
      const landedBaseRef = `refs/heads/${previous.baseBranch}`;
      const landedPresent = await this.contains(project.repoPath, previous.landedCommit, landedBaseRef).catch(() => false);
      if (landedPresent) {
        const sourceMatchesLanded =
          !source ||
          (sourceCheckout &&
            !sourceCheckout.dirty &&
            previous.worktreeId === source.id &&
            previous.headCommit === sourceCheckout.head);
        if (sourceMatchesLanded) {
          landedDelivery = previous;
        }
      }
    }

    if (!landedDelivery && !source) {
      const { remotes, selectedRemoteInfo } = await selectProjectRemote(project.repoPath, gitPolicy, options.remote).catch(
        () => ({ remotes: [], selectedRemoteInfo: undefined })
      );
      return {
        snapshot: {
          projectId,
          epicId,
          revision: computeRevision(["unavailable", projectId, epicId]),
          strategy: gitPolicy.uploadMode === "direct_main" ? "direct_main" : "cherry_pick_pr",
          policy: gitPolicy,
          defaultBranch,
          remotes,
          ...(selectedRemoteInfo ? { selectedRemote: selectedRemoteInfo.name } : {}),
          targetBranch: defaultBranch,
          needsRebase: false,
          hasUncommittedChanges: false,
          ahead: 0,
          behind: 0,
          remoteBranchExists: false,
          verifyCommands,
          conflictFiles: [],
          ...(latestDelivery ? { latestDelivery } : {}),
          upToDateWithDelivery: false,
          canPush: false,
          blockReason: previous?.landedCommit
            ? "基准分支已不再包含上次的合入提交，且找不到可用的隔离工作树。"
            : "找不到母单关联的隔离工作树或已合入提交。",
        },
        project,
        key,
        mainWorktree,
      };
    }

    // Path A: Epic has already landed locally (with landedCommit, worktree may already be cleaned up).
    if (landedDelivery && landedDelivery.landedCommit && landedDelivery.baseBranch) {
      const landedCommit = landedDelivery.landedCommit;
      const landedBaseBranch = landedDelivery.baseBranch;
      const strategy: EpicGitPushStrategy =
        gitPolicy.uploadMode === "direct_main" ? "direct_main" : "cherry_pick_pr";
      const { remotes, selectedRemoteInfo, blockReason: remoteBlock } = await selectProjectRemote(
        project.repoPath,
        gitPolicy,
        options.remote
      );
      let blockReason = remoteBlock;
      let conflictFiles: string[] = [];

      if (strategy === "direct_main") {
        const targetBranch = options.targetBranch?.trim()
          ? await validateTargetBranch(project.repoPath, options.targetBranch)
          : landedBaseBranch;
        if (targetBranch === "flow-tickets") {
          blockReason ??= "禁止推送到单子元数据保留分支 flow-tickets。";
        }
        const localHead = (await runGit(project.repoPath, ["rev-parse", `refs/heads/${landedBaseBranch}`])).stdout.trim();
        let ahead = 0;
        let behind = 0;
        let remoteBranchExists = false;
        let remoteTargetCommit: string | undefined;

        if (selectedRemoteInfo) {
          const remoteTarget = await fetchRemoteBranch(project.repoPath, selectedRemoteInfo.name, targetBranch);
          if (remoteTarget.fetchError) {
            blockReason ??= `拉取远端分支状态失败：${remoteTarget.fetchError}`;
          }
          remoteBranchExists = remoteTarget.exists;
          remoteTargetCommit = remoteTarget.commit;
          if (remoteTarget.exists && remoteTarget.commit) {
            const counts = await revListLeftRight(project.repoPath, localHead, remoteTarget.commit);
            ahead = counts.ahead;
            behind = counts.behind;
            if (behind > 0) {
              blockReason ??= `远端分支 ${selectedRemoteInfo.name}/${targetBranch} 存在未同步的新提交（落后 ${behind} 个提交），Flow 已拒绝强制推送。请先拉取合并远端更新后再重试。`;
            }
          } else {
            ahead = await countRevList(project.repoPath, [localHead]);
          }
        }

        const compareUrl =
          selectedRemoteInfo && targetBranch !== defaultBranch
            ? buildCompareUrl(selectedRemoteInfo.url, defaultBranch, targetBranch)
            : undefined;
        const upToDateWithDelivery = Boolean(
          latestDelivery &&
            latestDelivery.commitSha === localHead &&
            latestDelivery.branch === targetBranch &&
            (!selectedRemoteInfo || latestDelivery.remote === selectedRemoteInfo.name)
        );
        const revision = computeRevision([
          "direct_main",
          selectedRemoteInfo?.name,
          targetBranch,
          landedBaseBranch,
          localHead,
          remoteTargetCommit,
          landedCommit,
          gitPolicy.uploadMode,
        ]);

        return {
          snapshot: {
            projectId,
            epicId,
            revision,
            strategy,
            policy: gitPolicy,
            defaultBranch,
            remotes,
            ...(selectedRemoteInfo ? { selectedRemote: selectedRemoteInfo.name } : {}),
            targetBranch,
            headCommit: localHead,
            landedCommit,
            ...(remoteTargetCommit ? { remoteDefaultCommit: remoteTargetCommit } : {}),
            needsRebase: false,
            hasUncommittedChanges: false,
            ahead,
            behind,
            remoteBranchExists,
            verifyCommands: [],
            conflictFiles,
            ...(compareUrl ? { compareUrl } : {}),
            ...(latestDelivery ? { latestDelivery } : {}),
            upToDateWithDelivery,
            canPush: !blockReason,
            ...(blockReason ? { blockReason } : {}),
          },
          project,
          key,
          mainWorktree,
          landedBaseBranch,
          landedDelivery,
          selectedRemoteUrl: selectedRemoteInfo?.url,
        };
      }

      // strategy === "cherry_pick_pr": extract clean PR branch from origin/<defaultBranch> + landedCommit
      const suggestedBranch = suggestEpicPrBranch(epicId, gitPolicy, undefined, defaultBranch);
      const targetBranch = options.targetBranch?.trim()
        ? await validateTargetBranch(project.repoPath, options.targetBranch)
        : suggestedBranch;

      if (targetBranch === "flow-tickets") {
        blockReason ??= "禁止推送到单子元数据保留分支 flow-tickets。";
      } else if (targetBranch === defaultBranch) {
        blockReason ??= `当前项目交付规范为 branch_pr，禁止直接推送默认主分支 "${defaultBranch}"，请使用特性分支（建议：${suggestedBranch}）推送。`;
      } else if (gitPolicy.branchPrefix && !targetBranch.startsWith(gitPolicy.branchPrefix)) {
        blockReason ??= `当前项目交付规范要求特性分支以前缀 "${gitPolicy.branchPrefix}" 开头（建议：${suggestedBranch}）。`;
      }

      let remoteDefaultCommit: string | undefined;
      let remoteTargetCommit: string | undefined;
      let remoteBranchExists = false;
      let ahead = 1;
      let behind = 0;
      let landedSpec: Awaited<ReturnType<typeof resolveLandedCommitSpec>> | undefined;

      if (selectedRemoteInfo) {
        const remoteDefault = await fetchRemoteBranch(project.repoPath, selectedRemoteInfo.name, defaultBranch);
        if (remoteDefault.fetchError) {
          blockReason ??= `拉取远端默认分支失败：${remoteDefault.fetchError}`;
        } else if (!remoteDefault.exists || !remoteDefault.commit) {
          blockReason ??= `远端仓库尚无默认分支 "${defaultBranch}"，请先推送默认分支后再抽干净分支提 PR。`;
        } else {
          remoteDefaultCommit = remoteDefault.commit;
          landedSpec = await resolveLandedCommitSpec(
            project.repoPath,
            landedCommit,
            landedDelivery.mode,
            landedDelivery.baseCommit
          );
          if (landedSpec.kind === "range" && landedSpec.startBase) {
            ahead = Math.max(1, await countRevList(project.repoPath, [`${landedSpec.startBase}..${landedSpec.tipCommit}`]));
          }
          if (landedSpec.startBase) {
            try {
              const preview = await previewMergeAgainstCommit({
                repoPath: project.repoPath,
                baseCommit: remoteDefault.commit,
                headCommit: landedSpec.tipCommit,
                mergeBase: landedSpec.startBase,
              });
              if (preview.empty) {
                blockReason ??= "远端默认分支已包含该母单的全部代码变更，无需重复创建 PR 分支。";
              }
            } catch (error) {
              if (error instanceof DeliveryConflictError) {
                conflictFiles = error.files;
                blockReason ??= "将已合入提交 cherry-pick 到最新远端默认分支将产生冲突，请先处理冲突后再提 PR。";
              } else {
                blockReason ??= message(error);
              }
            }
          }
        }

        const remoteTarget = await fetchRemoteBranch(project.repoPath, selectedRemoteInfo.name, targetBranch);
        remoteBranchExists = remoteTarget.exists;
        remoteTargetCommit = remoteTarget.commit;
        if (remoteTarget.exists && remoteTarget.commit && remoteDefaultCommit) {
          const sameAsDefault = remoteTarget.commit === remoteDefaultCommit;
          if (!sameAsDefault) {
            behind = 1;
          }
        }
      }

      const commits = await this.collectEpicCommits(
        project.repoPath,
        landedSpec?.startBase ?? landedDelivery.baseCommit,
        landedSpec?.tipCommit ?? landedCommit,
      );
      const prDraft = buildEpicPrDraft(epic, tickets, commits);
      const githubRepoName = selectedRemoteInfo
        ? await this.resolveGithubRepoName(project.repoPath, selectedRemoteInfo.name, selectedRemoteInfo.url)
        : undefined;
      let detectedPr =
        pullRequest && pullRequest.headBranch === targetBranch && pullRequest.baseBranch === defaultBranch
          ? pullRequest
          : undefined;
      let prCheckError: string | undefined;
      if (githubRepoName && targetBranch !== defaultBranch) {
        const lookup = await this.detectExistingPullRequest({
          repo: githubRepoName,
          head: targetBranch,
          base: defaultBranch,
          expectedHeadSha: remoteTargetCommit,
          key,
          projectId,
          epicId,
          persistedPr: pullRequest,
          useCache: false,
        });
        detectedPr = lookup.pullRequest;
        prCheckError = lookup.error;
      }

      const compareUrl =
        selectedRemoteInfo && targetBranch !== defaultBranch
          ? buildCompareUrl(selectedRemoteInfo.url, defaultBranch, targetBranch)
          : undefined;
      const upToDateWithDelivery = Boolean(
        latestDelivery &&
          pushed?.landedCommit === landedCommit &&
          latestDelivery.branch === targetBranch &&
          (!selectedRemoteInfo || latestDelivery.remote === selectedRemoteInfo.name) &&
          (!remoteTargetCommit || latestDelivery.commitSha === remoteTargetCommit)
      );
      const revision = computeRevision([
        "cherry_pick_pr",
        selectedRemoteInfo?.name,
        targetBranch,
        landedCommit,
        remoteDefaultCommit,
        remoteTargetCommit,
        gitPolicy.uploadMode,
      ]);

      return {
        snapshot: {
          projectId,
          epicId,
          revision,
          strategy,
          policy: gitPolicy,
          defaultBranch,
          remotes,
          ...(selectedRemoteInfo ? { selectedRemote: selectedRemoteInfo.name } : {}),
          targetBranch,
          suggestedBranch,
          headCommit: landedCommit,
          landedCommit,
          ...(remoteDefaultCommit ? { remoteDefaultCommit } : {}),
          needsRebase: false,
          hasUncommittedChanges: false,
          ahead,
          behind,
          remoteBranchExists,
          verifyCommands: [],
          conflictFiles,
          ...(compareUrl ? { compareUrl } : {}),
          ...(githubRepoName ? { githubRepo: githubRepoName } : {}),
          ...(detectedPr ? { pullRequest: detectedPr } : {}),
          suggestedPrTitle: prDraft.title,
          suggestedPrBody: prDraft.body,
          ...(prCheckError ? { prCheckError } : {}),
          ...(latestDelivery ? { latestDelivery } : {}),
          upToDateWithDelivery,
          canPush: !blockReason,
          ...(blockReason ? { blockReason } : {}),
        },
        project,
        key,
        mainWorktree,
        landedBaseBranch,
        landedDelivery,
        selectedRemoteUrl: selectedRemoteInfo?.url,
        githubRepoName,
        persistedPr: detectedPr ?? pullRequest,
      };
    }

    // Path B: Epic is still in its isolated worktree (not landed locally) -> rebase on origin/<defaultBranch> + verify + push feature branch without touching local main.
    const activeSource = source!;
    const strategy: EpicGitPushStrategy = "worktree_pr";
    const { remotes, selectedRemoteInfo, blockReason: remoteBlock } = await selectProjectRemote(
      activeSource.path,
      gitPolicy,
      options.remote
    );
    let blockReason = sourceError ?? remoteBlock;
    let conflictFiles = [...sourceConflictFiles];

    const suggestedBranch = suggestEpicPrBranch(epicId, gitPolicy, activeSource.branch, defaultBranch);
    const targetBranch = options.targetBranch?.trim()
      ? await validateTargetBranch(activeSource.path, options.targetBranch)
      : suggestedBranch;

    if (sourceCheckout?.dirty) {
      blockReason ??= "隔离工作树存在未提交改动，请先提交后再变基并推送提 PR。";
    }

    if (targetBranch === "flow-tickets") {
      blockReason ??= "禁止推送到单子元数据保留分支 flow-tickets。";
    } else if (gitPolicy.uploadMode === "direct_main" && !options.targetBranch?.trim()) {
      blockReason ??= `当前项目交付规范为 direct_main 且母单尚未合入本地默认分支 "${defaultBranch}"，请先合入本地默认分支后再直推，或指定特性分支推送提 PR。`;
    } else if (targetBranch === defaultBranch) {
      blockReason ??= `当前项目交付规范为 branch_pr，禁止直接推送默认主分支 "${defaultBranch}"，请使用特性分支（建议：${suggestedBranch}）推送。`;
    } else if (gitPolicy.branchPrefix && !targetBranch.startsWith(gitPolicy.branchPrefix)) {
      blockReason ??= `当前项目交付规范要求特性分支以前缀 "${gitPolicy.branchPrefix}" 开头（建议：${suggestedBranch}）。`;
    }

    let remoteDefaultCommit: string | undefined;
    let remoteTargetCommit: string | undefined;
    let remoteBranchExists = false;
    let needsRebase = false;
    let ahead = 0;
    let behind = 0;

    if (selectedRemoteInfo && sourceCheckout) {
      const remoteDefault = await fetchRemoteBranch(activeSource.path, selectedRemoteInfo.name, defaultBranch);
      if (remoteDefault.fetchError) {
        blockReason ??= `拉取远端默认分支失败：${remoteDefault.fetchError}`;
      } else if (remoteDefault.exists && remoteDefault.commit) {
        remoteDefaultCommit = remoteDefault.commit;
        needsRebase = !(await isAncestor(activeSource.path, remoteDefault.commit, sourceCheckout.head));
        if (!sourceCheckout.dirty) {
          try {
            const preview = await previewMergeAgainstCommit({
              repoPath: activeSource.path,
              baseCommit: remoteDefault.commit,
              headCommit: sourceCheckout.head,
            });
            if (preview.empty) {
              blockReason ??= "当前隔离工作树相对远端默认分支没有待推送的代码变更。";
            }
          } catch (error) {
            if (error instanceof DeliveryConflictError) {
              conflictFiles = error.files;
              blockReason ??= "基于最新远端默认分支变基将产生冲突，请先在隔离工作树中解决冲突。";
            } else {
              blockReason ??= message(error);
            }
          }
        }
      }

      const remoteTarget = await fetchRemoteBranch(activeSource.path, selectedRemoteInfo.name, targetBranch);
      remoteBranchExists = remoteTarget.exists;
      remoteTargetCommit = remoteTarget.commit;
      if (remoteTarget.exists && remoteTarget.commit) {
        const counts = await revListLeftRight(activeSource.path, sourceCheckout.head, remoteTarget.commit);
        ahead = counts.ahead;
        behind = counts.behind;
        if (!needsRebase && behind > 0) {
          blockReason ??= `远端分支 ${selectedRemoteInfo.name}/${targetBranch} 存在未同步的新提交（落后 ${behind} 个提交），Flow 已拒绝强制推送。`;
        }
      } else if (remoteDefaultCommit) {
        ahead = await countRevList(activeSource.path, [`${remoteDefaultCommit}..${sourceCheckout.head}`]);
      } else if (activeSource.baseCommit && activeSource.baseCommit !== "UNBORN") {
        ahead = await countRevList(activeSource.path, [`${activeSource.baseCommit}..${sourceCheckout.head}`]);
      }
    }

    const commits = await this.collectEpicCommits(
      activeSource.path,
      remoteDefaultCommit ?? activeSource.baseCommit,
      sourceCheckout?.head,
    );
    const prDraft = buildEpicPrDraft(epic, tickets, commits);
    const githubRepoName = selectedRemoteInfo
      ? await this.resolveGithubRepoName(activeSource.path, selectedRemoteInfo.name, selectedRemoteInfo.url)
      : undefined;
    let detectedPr =
      pullRequest && pullRequest.headBranch === targetBranch && pullRequest.baseBranch === defaultBranch
        ? pullRequest
        : undefined;
    let prCheckError: string | undefined;
    if (githubRepoName && targetBranch !== defaultBranch) {
      const lookup = await this.detectExistingPullRequest({
        repo: githubRepoName,
        head: targetBranch,
        base: defaultBranch,
        expectedHeadSha: remoteTargetCommit ?? sourceCheckout?.head,
        key,
        projectId,
        epicId,
        persistedPr: pullRequest,
        useCache: false,
      });
      detectedPr = lookup.pullRequest;
      prCheckError = lookup.error;
    }

    const compareUrl =
      selectedRemoteInfo && targetBranch !== defaultBranch
        ? buildCompareUrl(selectedRemoteInfo.url, defaultBranch, targetBranch)
        : undefined;
    const upToDateWithDelivery = Boolean(
      latestDelivery &&
        sourceCheckout &&
        !sourceCheckout.dirty &&
        !needsRebase &&
        latestDelivery.commitSha === sourceCheckout.head &&
        latestDelivery.branch === targetBranch &&
        (!selectedRemoteInfo || latestDelivery.remote === selectedRemoteInfo.name)
    );
    const revision = computeRevision([
      "worktree_pr",
      selectedRemoteInfo?.name,
      targetBranch,
      activeSource.id,
      sourceCheckout?.head,
      String(Boolean(sourceCheckout?.dirty)),
      remoteDefaultCommit,
      remoteTargetCommit,
      gitPolicy.uploadMode,
    ]);

    return {
      snapshot: {
        projectId,
        epicId,
        revision,
        strategy,
        policy: gitPolicy,
        defaultBranch,
        remotes,
        ...(selectedRemoteInfo ? { selectedRemote: selectedRemoteInfo.name } : {}),
        targetBranch,
        suggestedBranch,
        sourceWorktreeId: activeSource.id,
        sourceBranch: activeSource.branch,
        headCommit: sourceCheckout?.head,
        ...(remoteDefaultCommit ? { remoteDefaultCommit } : {}),
        needsRebase,
        hasUncommittedChanges: Boolean(sourceCheckout?.dirty),
        ahead,
        behind,
        remoteBranchExists,
        verifyCommands,
        conflictFiles,
        ...(compareUrl ? { compareUrl } : {}),
        ...(githubRepoName ? { githubRepo: githubRepoName } : {}),
        ...(detectedPr ? { pullRequest: detectedPr } : {}),
        suggestedPrTitle: prDraft.title,
        suggestedPrBody: prDraft.body,
        ...(prCheckError ? { prCheckError } : {}),
        ...(latestDelivery ? { latestDelivery } : {}),
        upToDateWithDelivery,
        canPush: !blockReason,
        ...(blockReason ? { blockReason } : {}),
      },
      project,
      key,
      source: activeSource,
      sourceCheckout,
      mainWorktree,
      selectedRemoteUrl: selectedRemoteInfo?.url,
      githubRepoName,
      persistedPr: detectedPr ?? pullRequest,
      remoteVerifyFailed,
    };
  }

  async pushGit(options: PushEpicGitOptions): Promise<{
    delivery: EpicDeliveryState;
    gitDelivery: TicketGitDeliveryRecord;
    pullRequest?: EpicPullRequestRecord;
    strategy: EpicGitPushStrategy;
    rebased: boolean;
  }> {
    if (this.getTrainEntry({ projectId: options.projectId, epicId: options.epicId })) {
      throw new Error("母单正在合入列车中，请等待合入完成后再推送远端。");
    }
    const initial = await this.inspectGitPushInternal(options);
    const lockId =
      initial.snapshot.strategy === "worktree_pr"
        ? initial.source?.id
        : initial.mainWorktree?.id;

    if (lockId) {
      if (this.operations.has(lockId) || (!this.hooks.ensureIdle && this.store.hasRunningTasks(lockId))) {
        throw new Error("目标工作区仍有任务正在进行，请稍后再试。");
      }
      if (initial.snapshot.strategy === "worktree_pr" || initial.snapshot.strategy === "direct_main") {
        this.hooks.ensureIdle?.(lockId);
      }
      this.operations.add(lockId);
    }

    let gitDelivery: TicketGitDeliveryRecord;
    let pullRequest: EpicPullRequestRecord | undefined;
    let strategy: EpicGitPushStrategy;
    let rebased = false;

    try {
      const inspected = await this.inspectGitPushInternal(options);
      const {
        snapshot: preflight,
        project,
        key,
        source,
        sourceCheckout,
        landedBaseBranch,
        landedDelivery,
        selectedRemoteUrl,
        githubRepoName,
        persistedPr,
        remoteVerifyFailed,
      } = inspected;
      strategy = preflight.strategy;

      if (options.revision !== undefined && preflight.revision !== options.revision) {
        throw new Error("母单或远端状态已变化，请重新预检后再推送。");
      }
      if (!preflight.canPush || !preflight.selectedRemote) {
        if (preflight.conflictFiles.length > 0) {
          throw new DeliveryConflictError(
            preflight.blockReason || "推送前预检发现冲突，请先解决冲突。",
            preflight.conflictFiles
          );
        }
        throw new Error(preflight.blockReason || "当前不满足母单 Git 上传条件，请先处理阻塞项。");
      }

      let validatedPr: { title: string; body: string; draft: boolean } | undefined;
      if (options.createPr) {
        if (strategy === "direct_main") {
          throw new Error("直推默认分支模式不支持创建 PR。");
        }
        if (!githubRepoName) {
          throw new Error("仅支持对 GitHub.com 仓库自动创建 PR，请先推送分支后使用对比链接手动创建。");
        }
        validatedPr = validatePullRequestDraft(
          options.prTitle !== undefined ? options.prTitle : (preflight.suggestedPrTitle ?? ""),
          options.prBody !== undefined ? options.prBody : (preflight.suggestedPrBody ?? ""),
          Boolean(options.prDraft),
        );
      }

      let pushedSourceHead: string | undefined;
      let didPush = false;

      if (strategy === "direct_main") {
        if (!preflight.landedCommit || !preflight.headCommit || !landedBaseBranch) {
          throw new Error("找不到已合入的本地默认分支提交，无法直推。");
        }
        gitDelivery = await pushDirectDefaultBranch({
          repoPath: project.repoPath,
          remoteName: preflight.selectedRemote,
          remoteUrl: selectedRemoteUrl ?? "",
          defaultBranch: landedBaseBranch,
          targetBranch: preflight.targetBranch,
          expectedHead: preflight.headCommit,
          landedCommit: preflight.landedCommit,
          pushedBy: options.pushedBy,
        });
        didPush = true;
      } else if (strategy === "cherry_pick_pr") {
        if (!preflight.landedCommit || !preflight.remoteDefaultCommit) {
          throw new Error("缺少已合入提交或远端默认分支基准，无法抽干净分支提 PR。");
        }
        if (options.createPr && preflight.upToDateWithDelivery && preflight.latestDelivery) {
          gitDelivery = preflight.latestDelivery;
        } else {
          gitDelivery = await pushLandedCommitAsPrBranch({
            repoPath: project.repoPath,
            remoteName: preflight.selectedRemote,
            remoteUrl: selectedRemoteUrl ?? "",
            defaultBranch: preflight.defaultBranch,
            remoteBaseCommit: preflight.remoteDefaultCommit,
            targetBranch: preflight.targetBranch,
            landedCommit: preflight.landedCommit,
            deliveryMode: landedDelivery?.mode,
            baseCommit: landedDelivery?.baseCommit,
            pushedBy: options.pushedBy,
          });
          didPush = true;
        }
      } else {
        // worktree_pr: rebase isolated worktree onto latest origin/<defaultBranch> + verify + push feature branch (never touching local main)
        if (!source || !sourceCheckout) {
          throw new Error("找不到母单关联的隔离工作树。");
        }
        let current = sourceCheckout;
        const needsVerifyRetry = Boolean(
          remoteVerifyFailed &&
            remoteVerifyFailed.worktreeId === source.id &&
            remoteVerifyFailed.headCommit === current.head
        );

        if (preflight.needsRebase && preflight.remoteDefaultCommit) {
          const preview = await previewMergeAgainstCommit({
            repoPath: source.path,
            baseCommit: preflight.remoteDefaultCommit,
            headCommit: current.head,
          });
          current = await this.rebaseOntoCommit(source, current, preflight.remoteDefaultCommit, preview.tree);
          rebased = true;
        }

        if ((rebased || needsVerifyRetry) && preflight.verifyCommands.length > 0) {
          const signal = this.closingController.signal;
          for (const command of preflight.verifyCommands) {
            const result = await this.runVerifyCommand(source.path, command, signal, 180_000);
            if (!result.ok) {
              this.store.appendEvent("ticket.epic.git.verify_failed", key, {
                worktreeId: source.id,
                headCommit: current.head,
              });
              const detail = (result.stderr || result.stdout).trim().slice(-300);
              throw new Error(`变基后验收失败 (exit ${result.exitCode})，未推送。 ${detail}`.trim());
            }
          }
          const afterVerify = await this.worktrees.deliveryCheckout(source);
          if (afterVerify.dirty || afterVerify.head !== current.head || afterVerify.tree !== current.tree) {
            throw new Error("验收命令运行后隔离工作树发生了变化，已中止推送，请先核对改动。");
          }
        }

        pushedSourceHead = current.head;
        const alreadySynced = Boolean(
          options.createPr &&
            !rebased &&
            !needsVerifyRetry &&
            preflight.remoteBranchExists &&
            preflight.ahead === 0 &&
            preflight.behind === 0
        );
        if (!alreadySynced) {
          const refspec =
            preflight.targetBranch === source.branch
              ? `refs/heads/${source.branch}:refs/heads/${preflight.targetBranch}`
              : `HEAD:refs/heads/${preflight.targetBranch}`;
          await pushRefNonForce(source.path, preflight.selectedRemote, refspec, {
            setUpstream: preflight.targetBranch === source.branch,
          });
          didPush = true;
        }

        const compareUrl =
          preflight.targetBranch !== preflight.defaultBranch
            ? buildCompareUrl(selectedRemoteUrl ?? "", preflight.defaultBranch, preflight.targetBranch)
            : undefined;
        gitDelivery =
          alreadySynced && preflight.upToDateWithDelivery && preflight.latestDelivery
            ? preflight.latestDelivery
            : {
                remote: preflight.selectedRemote,
                branch: preflight.targetBranch,
                commitSha: current.head,
                pushedAt: new Date().toISOString(),
                pushedBy: options.pushedBy.trim() || "local",
                ...(compareUrl ? { compareUrl } : {}),
              };
        if (!preflight.upToDateWithDelivery) didPush = true;
      }

      if (didPush) {
        this.store.appendEvent("ticket.epic.pushed", key, {
          projectId: options.projectId,
          epicId: options.epicId,
          delivery: gitDelivery,
          strategy,
          ...(preflight.landedCommit ? { landedCommit: preflight.landedCommit } : {}),
          ...(pushedSourceHead ? { sourceHead: pushedSourceHead } : {}),
        });
      }

      if (options.createPr && validatedPr && githubRepoName) {
        const existingOpen = await findPullRequestForBranch(this.githubApi, {
          repo: githubRepoName,
          head: preflight.targetBranch,
          base: preflight.defaultBranch,
          expectedHeadSha: gitDelivery.commitSha,
        });
        if (existingOpen && existingOpen.state === "OPEN") {
          pullRequest = existingOpen;
        } else {
          pullRequest = await createPullRequest(this.githubApi, {
            repo: githubRepoName,
            head: preflight.targetBranch,
            base: preflight.defaultBranch,
            title: validatedPr.title,
            body: validatedPr.body,
            draft: validatedPr.draft,
            expectedHeadSha: gitDelivery.commitSha,
          });
        }
        this.persistPullRequest(key, options.projectId, options.epicId, pullRequest, persistedPr);
        this.prLookupCache.set(
          `${githubRepoName}\0${preflight.targetBranch}\0${preflight.defaultBranch}\0${gitDelivery.commitSha}`,
          { checkedAt: Date.now(), pr: pullRequest },
        );
      }
    } finally {
      if (lockId) {
        this.operations.delete(lockId);
        this.hooks.refresh?.(lockId);
      }
    }

    const delivery = await this.inspect({ projectId: options.projectId, epicId: options.epicId });
    return { delivery, gitDelivery, ...(pullRequest ? { pullRequest } : {}), strategy, rebased };
  }

  private async rebaseOntoCommit(
    source: WorktreeRecord,
    current: Checkout,
    targetCommit: string,
    expectedTree: string
  ): Promise<Checkout> {
    if (await this.contains(source.path, targetCommit, current.head)) return current;
    try {
      await runGit(source.path, [
        "-c",
        "rerere.enabled=false",
        "rebase",
        "--merge",
        "--no-update-refs",
        "--no-autostash",
        "--no-fork-point",
        targetCommit,
      ]);
    } catch (error) {
      const dir = join(current.gitDir, "rebase-merge");
      const matches = (name: string, value: string) =>
        existsSync(join(dir, name)) && readFileSync(join(dir, name), "utf8").trim() === value;
      if (
        !matches("orig-head", current.head) ||
        !matches("head-name", "refs/heads/" + source.branch) ||
        !matches("onto", targetCommit)
      ) {
        throw error;
      }
      const conflictFiles = await runGit(source.path, ["diff", "--name-only", "--diff-filter=U", "-z", "--"]).then(
        ({ stdout }) => stdout.split("\0").filter(Boolean),
        () => []
      );
      try {
        await runGit(source.path, ["rebase", "--abort"]);
      } catch {
        throw new DeliveryConflictError("变基无法自动中止，已保留隔离工作树现场，请手动处理。", conflictFiles);
      }
      if (!conflictFiles.length) throw error;
      throw new DeliveryConflictError("基于最新远端默认分支变基发生冲突，已中止，请在隔离工作树中解决。", conflictFiles);
    }
    const updated = await this.worktrees.deliveryCheckout(source);
    if (
      updated.dirty ||
      updated.commonDir !== current.commonDir ||
      updated.tree !== expectedTree ||
      !(await this.contains(source.path, targetCommit, updated.head))
    ) {
      throw new Error("变基结果与预检不一致，请在隔离工作树中核对。");
    }
    return updated;
  }
}
