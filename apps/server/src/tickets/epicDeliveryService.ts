import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EpicAutoRunRecord, EpicDeliveryState, EpicLandPolicy, FlowCommand, ProjectRecord, WorktreeRecord } from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { DeliveryConflictError, type GitWorktreeManager } from "../git/worktreeManager.js";
import { runGit } from "../git/runGit.js";
import { runCommand } from "../workflow/runCommand.js";

type Target = { projectId: string; epicId: string };
type LandOptions = Partial<Pick<EpicLandPolicy, "mode" | "cleanupWorktree">>;
type Checkout = Awaited<ReturnType<GitWorktreeManager["deliveryCheckout"]>>;
type RebaseResult = {
  worktreeId: string;
  baseCommit: string;
  headCommit: string;
  verifiedHead?: string;
  conflictFiles?: string[];
};
type AutoDelivery = {
  run: EpicAutoRunRecord;
  signal: AbortSignal;
  policy: EpicLandPolicy;
  verifiedTickets?: ReadonlyMap<string, string>;
};
const defaults: EpicLandPolicy = { autoLand: false, mode: "squash", cleanupWorktree: false };

function validatePolicy(policy: EpicLandPolicy) {
  if ((policy.mode !== "squash" && policy.mode !== "merge") ||
      typeof policy.cleanupWorktree !== "boolean" || typeof policy.autoLand !== "boolean" ||
      (policy.verifyCommand !== undefined && typeof policy.verifyCommand !== "string")) {
    throw new Error("无效的母单合入策略。");
  }
  return policy;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export class EpicDeliveryService {
  private readonly landingByBase = new Map<string, Promise<void>>();

  constructor(
    private readonly store: FlowSqliteStore,
    private readonly worktrees: GitWorktreeManager,
    private readonly operations = new Set<string>(),
    private readonly hooks: {
      ensureIdle?: (id: string, owner?: EpicAutoRunRecord) => void;
      beforeCleanup?: (id: string) => Promise<void>;
      refresh?: (id: string) => void;
    } = {},
  ) {}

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
    return { snapshot, project, epic, key, policy, previous, rebase };
  }

  setPolicy(cmd: Extract<FlowCommand, { type: "ticket.epic.policy.set" }>) {
    const { key, policy: current } = this.context(cmd);
    if (!cmd.policy || typeof cmd.policy !== "object" || Array.isArray(cmd.policy) ||
        Object.keys(cmd.policy).some(k => k !== "verifyCommand" && !Object.hasOwn(defaults, k))) throw new Error("无效的母单合入策略。");
    const { mode, ...changes } = cmd.policy;
    const policy = validatePolicy(mode === "auto_merge"
      ? { ...current, autoLand: true, mode: "merge", cleanupWorktree: true, ...changes }
      : { ...current, ...changes, mode: mode === undefined ? current.mode : mode });
    this.store.appendEvent("ticket.epic.policy.set", key, { projectId: cmd.projectId, epicId: cmd.epicId, policy });
    return policy;
  }

  inspect(target: Target) {
    return this.evaluate(target);
  }

  getPolicy(target: Target) {
    return validatePolicy(this.context(target).policy);
  }

  // Only the runner can supply an owner. Never accept this exemption from an RPC.
  finishAutoRun(auto: AutoDelivery) {
    const { projectId, epicId } = auto.run;
    const options = auto.verifiedTickets?.size && auto.policy.autoLand ? auto.policy : undefined;
    return this.evaluate({ projectId, epicId }, options, auto);
  }

  land({ projectId, epicId, ...options }: Target & LandOptions) {
    return this.evaluate({ projectId, epicId }, options);
  }

  async cleanupEpic({ projectId, epicId }: Target): Promise<EpicDeliveryState> {
    const { snapshot, project, key, policy, previous } = this.context({ projectId, epicId });
    if (!project.isGitRepo) throw new Error("当前项目不是 Git 仓库。");
    const { run, tickets, ids, checkouts, candidates } = this.resolveContextSource(projectId, epicId, snapshot);
    if (candidates.length > 1) {
      throw new Error("子单分布在多个隔离工作树，无法一键清理。");
    }
    const source = candidates[0];
    if (!source) {
      if (previous?.worktreeId && ids.has(previous.worktreeId) && previous.landedCommit && previous.baseBranch &&
          await this.contains(project.repoPath, previous.landedCommit, "refs/heads/" + previous.baseBranch)) {
        return { ...previous, policy, cleanedUp: true, cleanupError: undefined };
      }
      throw new Error("找不到母单关联的可清理隔离工作树。");
    }
    if ((run?.worktreeId === source.id && run.branch && run.branch !== source.branch) ||
        tickets.some(t => t.worktreeId === source.id && t.branch && t.branch !== source.branch) ||
        snapshot.teamTickets.some(t => t.projectId === projectId && t.worktreeId === source.id && t.epicId !== epicId)) {
      throw new Error("母单工作树与单子记录不匹配或被其他母单占用，已保留。");
    }
    if (source.isMainCheckout || !source.branch.startsWith("flow/epic-")) {
      throw new Error("仅支持一键归档清理 flow/epic-* 隔离工作树与临时分支。");
    }
    if (this.store.listWorktreesForProject(project.id).some(w => w.parentWorktreeId === source.id)) {
      throw new Error("该工作树仍有子工作树依赖，请先清理子工作树。");
    }
    if (typeof this.worktrees.assertManagedPath === "function") {
      this.worktrees.assertManagedPath(source);
    }
    if (this.operations.has(source.id) || run?.status === "running" ||
        (!this.hooks.ensureIdle && this.store.hasRunningTasks(source.id))) {
      throw new Error("母单隔离工作树仍有任务正在进行，请稍后再试。");
    }
    this.hooks.ensureIdle?.(source.id);

    this.operations.add(source.id);
    try {
      const baseBranch = source.baseRef?.trim();
      const base = checkouts.find(w => source.parentWorktreeId ? w.id === source.parentWorktreeId : w.isMainCheckout);
      const state: EpicDeliveryState = {
        projectId,
        epicId,
        policy,
        status: "unavailable",
        worktreeId: source.id,
        branch: source.branch,
        baseBranch,
        ...(base ? { baseWorktreeId: base.id } : {}),
        conflictFiles: [],
      };
      if (!baseBranch || baseBranch.startsWith("-") || source.branch === baseBranch || baseBranch === "flow-tickets") {
        throw new Error(`无效的目标基准分支：${baseBranch || "(空)"}。`);
      }
      const target = typeof this.worktrees.deliveryRef === "function"
        ? await this.worktrees.deliveryRef(project.repoPath, baseBranch)
        : base
          ? await this.worktrees.deliveryCheckout(base)
          : (() => { throw new Error(`找不到目标分支引用 refs/heads/${baseBranch}。`); })();
      state.baseCommit = target.head;

      const from = await this.worktrees.deliveryCheckout(source);
      state.headCommit = from.head;
      state.hasUncommittedChanges = from.dirty;
      if (from.dirty) {
        throw new Error("隔离工作树存在未提交的本地改动，已拒绝清理。");
      }

      const landed = await this.detectAlreadyLanded(project, source, base, target, from, state, policy, previous);
      if (!landed) {
        throw new Error("母单尚未确认合入目标分支或存在未合入本地改动，已拒绝清理。");
      }

      await this.cleanup(project, source, from.head, { requireEpicPrefix: true });
      const delivery: EpicDeliveryState = {
        ...landed,
        policy,
        status: "landed",
        worktreeId: source.id,
        branch: source.branch,
        baseBranch,
        ...(base ? { baseWorktreeId: base.id } : {}),
        baseCommit: landed.baseCommit ?? target.head,
        headCommit: from.head,
        hasUncommittedChanges: false,
        landedCommit: landed.landedCommit ?? target.head,
        landedAt: landed.landedAt ?? new Date().toISOString(),
        cleanedUp: true,
        cleanupError: undefined,
      };
      this.store.appendEvent("ticket.epic.landed", key, { projectId, epicId, delivery });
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

  private async evaluate({ projectId, epicId }: Target, land?: LandOptions, auto?: AutoDelivery): Promise<EpicDeliveryState> {
    const { snapshot, project, epic, key, policy, previous, rebase } = this.context({ projectId, epicId });
    const { mode, cleanupWorktree } = validatePolicy({
      ...policy,
      ...(land?.mode !== undefined && { mode: land.mode }),
      ...(land?.cleanupWorktree !== undefined && { cleanupWorktree: land.cleanupWorktree }),
    });
    const state: EpicDeliveryState = { projectId, epicId, policy, status: "unavailable", conflictFiles: [] };
    if (!project.isGitRepo) return { ...state, reason: "当前项目不是 Git 仓库。" };
    const { run, tickets, ids, checkouts, candidates } = this.resolveContextSource(projectId, epicId, snapshot);
    if (candidates.length > 1) {
      return { ...state, status: "blocked", reason: "子单分布在多个隔离工作树，请先确认交付范围。" };
    }
    const source = candidates[0];
    if (!source) {
      if (previous?.worktreeId && ids.has(previous.worktreeId) && previous.landedCommit && previous.baseBranch) {
        try {
          if (await this.contains(project.repoPath, previous.landedCommit, "refs/heads/" + previous.baseBranch)) {
            return { ...previous, policy };
          }
        } catch (error) {
          return { ...state, reason: message(error) };
        }
        return { ...state, reason: "基准分支已不再包含上次的合入提交。" };
      }
      return { ...state, reason: "找不到母单关联的本地隔离工作树。" };
    }
    const baseBranch = source.baseRef?.trim();
    state.worktreeId = source.id;
    state.branch = source.branch;
    state.baseBranch = baseBranch;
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
    let release: (() => void) | undefined;
    try {
      // Sibling epics may finish together. Re-read the entire context after the
      // previous landing, but still reject duplicate requests for the same source.
      const pending = land && base ? this.landingByBase.get(base.id) : undefined;
      if (land && base && pending && !this.operations.has(source.id)) {
        await pending;
        auto?.signal.throwIfAborted();
        return this.evaluate({ projectId, epicId }, land, auto);
      }
      if (auto && source.id !== auto.run.worktreeId) throw new Error("母单隔离工作树已变化。");
      if (auto && land && (!base || !base.isMainCheckout || base.branch !== project.defaultBranch)) {
        throw new Error(`自动合入仅支持项目主工作区的 ${project.defaultBranch} 分支。`);
      }
      for (const id of checkIds) {
        if (this.operations.has(id) || (run?.status === "running" && run !== auto?.run) ||
            (!this.hooks.ensureIdle && this.store.hasRunningTasks(id))) {
          throw new Error(land ? "母单或基准工作区仍有任务正在进行，请稍后再试。" : "母单隔离工作树仍有任务正在进行，请稍后再试。");
        }
        this.hooks.ensureIdle?.(id, auto?.run);
      }
      if (land && base) {
        lockedIds.forEach(id => this.operations.add(id));
        this.landingByBase.set(base.id, new Promise<void>(resolve => { release = resolve; }));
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
          return { ...state, status: "base_dirty", reason: `基准工作区 ${base.branch} 有未提交的更改，请先处理。` };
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
        return { ...previous, policy };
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
      const preview = await this.worktrees.previewDelivery(base ?? { path: project.repoPath }, source, target, from);
      if (preview.tree === target.tree) {
        if (hasCommitsSinceBase) {
          return this.equivalentLandedState(state, target.head, "squash_equivalent");
        }
        return { ...state, status: "no_changes", reason: "没有需要合入的代码变更。" };
      }
      // Keep checking against the original fork on retries. A failed check
      // must not be bypassed just because the base is now an ancestor.
      // However, if the epic branch already contains the rewritten base head
      // (e.g. after syncing main to origin/main and rebasing the epic), allow it.
      const advanced = source.baseCommit !== target.head;
      if (
        advanced &&
        !await this.contains(source.path, source.baseCommit, target.head) &&
        !await this.contains(source.path, target.head, from.head)
      ) {
        throw new Error("基准分支历史已改写，请先核对母单分叉点。");
      }
      if (!land || !base || !targetCheckout) return { ...state, status: "ready" };

      const verified = auto?.verifiedTickets ?? new Map(tickets.map(t => [t.id, t.updatedAt]));
      const beforeMerge = () => {
        auto?.signal.throwIfAborted();
        const latest = this.context({ projectId, epicId });
        const current = latest.snapshot.teamTickets.filter(t => t.projectId === projectId && t.epicId === epicId);
        if (latest.key !== key || (auto && (!latest.policy.autoLand || latest.policy.mode !== mode ||
            latest.policy.cleanupWorktree !== cleanupWorktree)) ||
            latest.policy.verifyCommand !== (auto ? auto.policy : policy).verifyCommand ||
            current.length !== verified.size || current.some(t =>
              verified.get(t.id) !== t.updatedAt ||
              (auto && t.status !== "done" && !(t.status === "in_review" && auto.run.completedTicketIds.includes(t.id))))) {
          throw new Error("母单策略或子单状态已变化，请重新核对后合入。");
        }
      };
      const rebaseAndVerify = async (current: Checkout) => {
        state.headCommit = current.head;
        state.hasUncommittedChanges = false;
        const rebased = await this.rebase(key, source, current, target.head, preview.tree, auto);
        state.headCommit = rebased.head;
        const commands = new Set([...tickets.map(t => t.verifyCommand?.trim()), policy.verifyCommand?.trim()]);
        const signal = auto?.signal ?? new AbortController().signal;
        for (const command of commands) {
          if (!command) continue;
          beforeMerge();
          const result = await runCommand(source.path, command, signal, 180_000);
          if (!result.ok) {
            const detail = (result.stderr || result.stdout).trim().slice(-300);
            throw new Error(`变基后验收失败 (exit ${result.exitCode})，未合入。 ${detail}`.trim());
          }
        }
        return rebased;
      };
      beforeMerge();
      const { head, commit } = await this.worktrees.landDelivery(base, source, targetCheckout, from, preview,
        mode, `[${epic.id}] ${epic.title}`, { beforeMerge, rebaseAndVerify: advanced ? rebaseAndVerify : undefined });
      const delivery: EpicDeliveryState = {
        ...state, status: "landed", mode, headCommit: head, hasUncommittedChanges: false,
        landedCommit: commit, landedAt: new Date().toISOString(), landedSource: "local", cleanedUp: false,
      };
      if (cleanupWorktree) {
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
      if (error instanceof DeliveryConflictError) {
        return { ...state, status: "conflict", reason: error.message, conflictFiles: error.files };
      }
      return { ...state, status: "blocked", reason: message(error) };
    } finally {
      if (release && base) {
        this.landingByBase.delete(base.id);
        release();
        for (const id of lockedIds) {
          this.operations.delete(id);
          this.hooks.refresh?.(id);
        }
      }
    }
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

  private async cleanup(
    project: ProjectRecord,
    source: WorktreeRecord,
    head: string,
    options?: { requireEpicPrefix?: boolean },
  ) {
    const prefix = options?.requireEpicPrefix ? "flow/epic-" : "flow/";
    if (!source.branch.startsWith(prefix) || this.store.listWorktreesForProject(project.id)
      .some(w => w.parentWorktreeId === source.id)) {
      throw new Error(options?.requireEpicPrefix
        ? "工作树不是 flow/epic-* 临时工作树或仍有子工作树。"
        : "工作树不是临时工作树或仍有子工作树。");
    }
    await this.hooks.beforeCleanup?.(source.id);
    const latest = await this.worktrees.deliveryCheckout(source);
    if (latest.dirty || latest.head !== head) throw new Error("隔离工作树已有新改动，已保留。");
    await this.worktrees.removeIsolatedWorktree(project, source);
    this.store.deleteWorktree(source.id);
    await this.worktrees.deleteLandedBranch(project, source, head);
  }
}
