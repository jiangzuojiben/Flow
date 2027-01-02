import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  botsForProject,
  buildTicketWorkspaceNaming,
  canLaunch,
  chooseAgent,
  DEFAULT_FORMAL_TICKET_KIND,
  DEFAULT_TEMP_TICKET_KIND,
  operationNames,
  ticketSplitContext,
  validateBranchSlug,
} from "@flow/shared";
import type {
  AgentProviderId, AgentSessionRecord, EpicDeliveryState, FlowCommand, ProjectRecord, TeamTicketRecord,
  TicketCommentRecord, TicketEpicRecord, TicketGitDeliveryRecord, WorktreeRecord, LocalTempTicketRecord,
} from "@flow/shared";
import type { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import { modelRoster } from "../adapters/cliHealth.js";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { assertWorktreeGitRoot } from "../git/indexActions.js";
import { operationAt } from "../git/integrationStatus.js";
import { runGit } from "../git/runGit.js";
import {
  isAncestor,
  pushRefNonForce,
  refExists,
  resolveProjectGitPolicy,
  sanitizeGitText,
  selectProjectRemote,
  validateTargetBranch,
} from "../git/ticketPush.js";
import type { GitWorktreeManager } from "../git/worktreeManager.js";
import { requireProjectBot, resolveBotRuntime } from "../projectSpace/botRuntime.js";
import { createTicketWorktree, discardTicketWorktree } from "../projectSpace/worktreeSetup.js";
import type { AgentSessionService } from "../sessions/agentSessionService.js";
import type { TicketData, TicketRepository } from "./ticketRepository.js";
import {
  cleanAgentSpec, exampleProposal, normalizeProposal, optionalPerson, parseProposal, priority, required,
  requiredPerson, strings, ticketCommentBody, ticketCommentKind, ticketKind, ticketTags, validateDependencies, validateTicket,
} from "./ticketData.js";
import { metadata, prepareAttachments } from "./attachments.js";
import { VISUAL_REVIEW_ROOT_DIR } from "../uiReview/artifacts.js";

type Command<T extends FlowCommand["type"]> = Extract<FlowCommand, { type: T }>;

function verifyCommandFor(project: ProjectRecord, explicit?: string) {
  return explicit?.trim() || project.defaultVerifyCommand?.trim() || undefined;
}

export interface TicketServiceEpicHooks {
  isEpicAutoRunning?: (projectId: string, epicId: string) => boolean;
  isEpicLanding?: (projectId: string, epicId: string) => boolean;
  isTicketVerifyRunning?: (projectId: string, ticketId: string) => boolean;
  inspectEpicDelivery?: (target: { projectId: string; epicId: string }) => Promise<EpicDeliveryState>;
  onEpicDeleted?: (projectId: string, epicId: string) => void;
  ensureWorktreeIdle?: (worktreeId: string) => void;
  beforeWorktreeCleanup?: (worktreeId: string) => Promise<void>;
  refreshWorktree?: (worktreeId: string) => void;
  acquireWorktreeGitLock?: (worktreeId: string) => () => void;
}

function nextEpicId(data: TicketData) {
  const next = data.epics.reduce((max, e) => Math.max(max, Number(e.id.slice(2))), 0) + 1;
  return "E-" + String(next).padStart(2, "0");
}

function findTicket(data: TicketData, id: string) {
  const ticket = data.tickets.find(t => t.id === id);
  if (!ticket) throw new Error(`找不到单子 ${id}`);
  return ticket;
}

function resolveWorktreeGitDir(wtPath: string, hint?: string): string | undefined {
  if (hint && existsSync(hint)) return hint;
  const dotGit = join(wtPath, ".git");
  if (!existsSync(dotGit)) return undefined;
  try {
    const stat = statSync(dotGit);
    if (stat.isDirectory()) return dotGit;
    if (stat.isFile()) {
      const raw = readFileSync(dotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(raw);
      if (match?.[1]) {
        const resolved = resolve(wtPath, match[1].trim());
        if (existsSync(resolved)) return resolved;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveWorktreeCommonGitDir(wtPath: string, hint?: string): string | undefined {
  const gitDir = resolveWorktreeGitDir(wtPath, hint);
  if (!gitDir) return undefined;
  const commonDirFile = join(gitDir, "commondir");
  if (existsSync(commonDirFile)) {
    try {
      const rel = readFileSync(commonDirFile, "utf8").trim();
      if (rel) {
        const resolved = resolve(gitDir, rel);
        if (existsSync(resolved)) return resolved;
      }
    } catch {
      // Fall back to gitDir
    }
  }
  return gitDir;
}

const VISUAL_REVIEW_GIT_EXCLUDE_RULE = `/${VISUAL_REVIEW_ROOT_DIR}/`;

export function ensureVisualReviewGitExclude(wtPath: string, gitDirHint?: string): void {
  const commonDir = resolveWorktreeCommonGitDir(wtPath, gitDirHint);
  if (!commonDir) return;
  try {
    const infoDir = join(commonDir, "info");
    mkdirSync(infoDir, { recursive: true });
    const excludePath = join(infoDir, "exclude");
    const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    const lines = existing.split(/\r?\n/).map(line => line.trim());
    if (
      lines.includes(VISUAL_REVIEW_GIT_EXCLUDE_RULE) ||
      lines.includes(`${VISUAL_REVIEW_ROOT_DIR}/`) ||
      lines.includes(VISUAL_REVIEW_ROOT_DIR)
    ) {
      return;
    }
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    writeFileSync(
      excludePath,
      `${existing}${prefix}# Flow visual review temporary artifacts\n${VISUAL_REVIEW_GIT_EXCLUDE_RULE}\n`,
      "utf8",
    );
  } catch {
    // Non-fatal: commitAutoTicket also excludes the pathspec explicitly when present.
  }
}

function assertNoGitOperation(wt: WorktreeRecord, gitDir?: string): void {
  if (!gitDir) return;
  const op = operationAt(gitDir);
  if (op) {
    throw new Error(`${wt.branch} 处于未完成的${operationNames[op]}中间态，已拒绝自动提交，请先解决冲突或中止操作。`);
  }
  if (existsSync(join(gitDir, "index.lock"))) {
    throw new Error(`${wt.branch} 存在未释放的 Git 锁文件，已拒绝自动提交，请稍后重试。`);
  }
}

function assertDependenciesDone(data: TicketData, dependsOn: string[]) {
  const waiting = dependsOn.filter(id => findTicket(data, id).status !== "done");
  if (waiting.length) throw new Error(`请先完成前置单 ${waiting.join("、")}`);
}

export class TicketService {
  private pending = new Map<string, Promise<unknown>>();
  private dirtyRemoteProjects = new Set<string>();
  private switching = false;
  private remote?: TicketRepository;
  private epicHooks: TicketServiceEpicHooks = {};

  constructor(
    private readonly store: FlowSqliteStore,
    private readonly git: TicketRepository,
    private readonly worktrees: GitWorktreeManager,
    private readonly sessions: AgentSessionService,
    private readonly adapters: AgentAdapterRegistry,
  ) {}

  setEpicHooks(hooks: TicketServiceEpicHooks) {
    this.epicHooks = { ...this.epicHooks, ...hooks };
  }

  get currentMemberName(): string {
    return this.store.teamHub.self?.name?.trim() || "local";
  }

  private get repository() { return this.remote ?? this.git; }
  private get name() { return required(this.store.teamHub.self?.name, "成员昵称"); }

  async drain() {
    await Promise.allSettled(this.pending.values());
  }

  async switchRepository(remote: TicketRepository | undefined, activate: () => void) {
    this.switching = true;
    try {
      await this.drain();
      activate();
      this.remote = remote;
      this.dirtyRemoteProjects.clear();
    } finally { this.switching = false; }
  }

  // ID allocation, dependency checks and snapshot publication share one queue per project.
  private async serial<T>(projectId: string, run: (project: ProjectRecord) => Promise<T>) {
    if (this.switching) throw new Error("正在切换团队服务器，请稍后重试");
    const task = Promise.resolve(this.pending.get(projectId)).catch(() => {}).then(() => {
      const project = this.store.getProject(projectId);
      if (!project) throw new Error("找不到项目");
      return run(project);
    });
    this.pending.set(projectId, task);
    try {
      return await task;
    } finally {
      if (this.pending.get(projectId) === task) this.pending.delete(projectId);
    }
  }

  private isConflictError(err: unknown): boolean {
    return err instanceof Error && (
      err.message.includes("团队单子已更新") ||
      err.message.includes("409") ||
      err.message.includes("请重新同步项目")
    );
  }

  private isHubKnownOffline(): boolean {
    return Boolean(this.remote && this.store.teamHub.paired && !this.store.teamHub.connected);
  }

  private readLocalSnapshotData(projectId: string): TicketData {
    const snap = this.store.getSnapshot();
    const epics = snap.ticketEpics.filter(e => e.projectId === projectId);
    const tickets = this.store.hydrateTicketAgents(
      projectId,
      snap.teamTickets.filter(t => t.projectId === projectId),
    );
    return { epics, tickets };
  }

  private async loadRemoteFreshWithLocalAgents(project: ProjectRecord): Promise<TicketData> {
    this.remote?.invalidate?.(project.id);
    const data = await this.repository.load(project);
    return { ...data, tickets: this.store.hydrateTicketAgents(project.id, data.tickets) };
  }

  private mergeLocalDirtyWithRemote(local: TicketData, remote: TicketData): TicketData {
    const localEpicById = new Map(local.epics.map(e => [e.id, e]));
    const remoteEpicIds = new Set(remote.epics.map(e => e.id));
    const mergedEpics: TicketEpicRecord[] = remote.epics.map(re => {
      const le = localEpicById.get(re.id);
      if (!le) return re;
      const lt = Date.parse(le.updatedAt);
      const rt = Date.parse(re.updatedAt);
      const preferLocal = Number.isFinite(lt) && Number.isFinite(rt) ? lt >= rt : le.updatedAt >= re.updatedAt;
      const maxNext = Math.max(le.nextTicketNumber ?? 0, re.nextTicketNumber ?? 0);
      return {
        ...(preferLocal ? le : re),
        ...(maxNext >= 1 ? { nextTicketNumber: maxNext } : {}),
      };
    });
    const isEmptyRemote = remote.epics.length === 0 && remote.tickets.length === 0 &&
      (remote.revision === undefined || remote.revision === "0");
    if (isEmptyRemote) {
      for (const le of local.epics) {
        if (!remoteEpicIds.has(le.id)) mergedEpics.push(le);
      }
    }

    const mergedEpicIds = new Set(mergedEpics.map(e => e.id));
    const localTicketById = new Map(local.tickets.map(t => [t.id, t]));
    const remoteTicketIds = new Set(remote.tickets.map(t => t.id));
    const fallbackAssignee = this.currentMemberName;

    const rawTickets: TeamTicketRecord[] = remote.tickets.map(rt => {
      const lt = localTicketById.get(rt.id);
      if (!lt) {
        return rt.assignee?.trim() ? rt : { ...rt, assignee: fallbackAssignee };
      }
      const lTime = Date.parse(lt.updatedAt);
      const rTime = Date.parse(rt.updatedAt);
      const preferLocal = Number.isFinite(lTime) && Number.isFinite(rTime)
        ? lTime >= rTime
        : lt.updatedAt >= rt.updatedAt;
      const base = preferLocal ? lt : rt;
      const agentSpec = lt.agentSpec ?? rt.agentSpec;
      const gitDelivery =
        lt.gitDelivery && rt.gitDelivery
          ? (lt.gitDelivery.pushedAt >= rt.gitDelivery.pushedAt ? lt.gitDelivery : rt.gitDelivery)
          : (base.gitDelivery ?? lt.gitDelivery ?? rt.gitDelivery);
      const mergedComments = (() => {
        const all = [...(rt.comments ?? []), ...(lt.comments ?? [])];
        if (!all.length) return undefined;
        const byId = new Map<string, TicketCommentRecord>();
        for (const c of all) if (!byId.has(c.id)) byId.set(c.id, c);
        return [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      })();
      return {
        ...base,
        assignee: base.assignee?.trim() || rt.assignee?.trim() || lt.assignee?.trim() || fallbackAssignee,
        attachments: rt.attachments,
        ...(mergedComments ? { comments: mergedComments } : {}),
        ...(agentSpec ? { agentSpec } : {}),
        ...(gitDelivery ? { gitDelivery } : {}),
      };
    });

    if (isEmptyRemote) {
      for (const lt of local.tickets) {
        if (!remoteTicketIds.has(lt.id) && mergedEpicIds.has(lt.epicId) && !lt.attachments?.length) {
          rawTickets.push(lt.assignee?.trim() ? lt : { ...lt, assignee: fallbackAssignee });
        }
      }
    }

    const ticketsByEpic = new Map<string, Set<string>>();
    for (const t of rawTickets) {
      let set = ticketsByEpic.get(t.epicId);
      if (!set) {
        set = new Set();
        ticketsByEpic.set(t.epicId, set);
      }
      set.add(t.id);
    }
    const mergedTickets = rawTickets.map(t => {
      const validIds = ticketsByEpic.get(t.epicId);
      const filteredDeps = validIds ? t.dependsOn.filter(dep => validIds.has(dep)) : [];
      return filteredDeps.length === t.dependsOn.length ? t : { ...t, dependsOn: filteredDeps };
    });

    for (const epic of mergedEpics) {
      validateDependencies(mergedTickets.filter(t => t.epicId === epic.id));
    }

    return {
      epics: mergedEpics,
      tickets: mergedTickets,
      revision: remote.revision,
      projectKey: remote.projectKey,
    };
  }

  private async flushDirtyProjectLocked(project: ProjectRecord): Promise<TicketData> {
    const local = this.readLocalSnapshotData(project.id);
    let remoteLatest = await this.loadRemoteFreshWithLocalAgents(project);
    let merged = this.mergeLocalDirtyWithRemote(local, remoteLatest);
    try {
      await this.repository.save(project, remoteLatest, merged);
    } catch (err) {
      if (!this.isConflictError(err)) throw err;
      remoteLatest = await this.loadRemoteFreshWithLocalAgents(project);
      merged = this.mergeLocalDirtyWithRemote(local, remoteLatest);
      await this.repository.save(project, remoteLatest, merged);
    }
    const synced = this.remote?.peekCached?.(project.id);
    const hydratedTickets = this.store.hydrateTicketAgents(project.id, (synced ?? merged).tickets);
    const finalData: TicketData = { ...(synced ?? merged), tickets: hydratedTickets };
    this.store.replaceTickets(project.id, finalData.epics, finalData.tickets, "ticket.synced");
    this.dirtyRemoteProjects.delete(project.id);
    return finalData;
  }

  async flushDirtyProjects(): Promise<void> {
    if (!this.remote || !this.dirtyRemoteProjects.size) return;
    const projectIds = [...this.dirtyRemoteProjects];
    await Promise.allSettled(
      projectIds.map(async projectId => {
        if (!this.store.getProject(projectId)) {
          this.dirtyRemoteProjects.delete(projectId);
          return;
        }
        try {
          await this.serial(projectId, async project => {
            if (!this.remote || !this.dirtyRemoteProjects.has(project.id)) return;
            await this.flushDirtyProjectLocked(project);
          });
        } catch (err) {
          console.warn("后台补推未同步单子状态失败，将在连接恢复后重试", projectId, err);
        }
      }),
    );
  }

  async reload(projectId: string, expectedRevision?: string) {
    try {
      await this.serial(projectId, async project => {
        if (this.remote && this.dirtyRemoteProjects.has(project.id)) {
          await this.flushDirtyProjectLocked(project);
          return;
        }
        if (this.remote) {
          if (expectedRevision && this.remote.peekCached?.(project.id)?.revision === expectedRevision) {
            return;
          }
          this.remote.invalidate?.(project.id);
        }
        const data = await this.repository.load(project);
        this.store.replaceTickets(projectId, data.epics, data.tickets, "ticket.loaded");
      });
    } catch (err) {
      // A missing checkout must not prevent Flow from starting or erase its last snapshot.
      console.warn("无法加载项目单子，保留本地快照", projectId, err);
    }
  }

  sync(projectId: string) {
    return this.serial(projectId, async project => {
      if (this.remote && this.dirtyRemoteProjects.has(project.id)) {
        const data = await this.flushDirtyProjectLocked(project);
        return {
          syncedEpics: data.epics.length,
          syncedTickets: data.tickets.length,
          remoteSynced: true,
          note: "已补推本地变更并同步团队服务器",
        };
      }
      const { data, remoteSynced, note } = await this.repository.sync(project);
      this.store.replaceTickets(projectId, data.epics, data.tickets, "ticket.synced");
      return { syncedEpics: data.epics.length, syncedTickets: data.tickets.length, remoteSynced, note };
    });
  }

  private async loadWithLocalAgents(project: ProjectRecord): Promise<TicketData> {
    if (this.remote && this.dirtyRemoteProjects.has(project.id)) {
      return this.flushDirtyProjectLocked(project);
    }
    const data = await this.repository.load(project);
    return { ...data, tickets: this.store.hydrateTicketAgents(project.id, data.tickets) };
  }

  resolveTicketProvider(requested?: AgentProviderId) {
    const { agents, settings } = this.adapters.settings;
    const matched = agents.find(a => a.providerId === requested && canLaunch(a, "chat"));
    return matched?.providerId ?? chooseAgent(agents, settings.preferred, "chat")?.providerId ?? "mock";
  }

  private async rollbackWorkspace(project: ProjectRecord, session?: AgentSessionRecord, worktree?: WorktreeRecord) {
    try {
      if (session) this.sessions.deleteSession(session.id);
      if (worktree) {
        await this.store.composition.whileRemoving(worktree.id, () => discardTicketWorktree(this.worktrees, project, worktree));
        this.store.deleteWorktree(worktree.id);
      }
    } catch (err) { console.warn("回滚新建单子工作区失败", err); }
  }

  private validateTempSummary(value: unknown, label: string): string {
    const cleaned = required(value, label);
    if (cleaned.includes("\0")) throw new Error(`${label}包含非法字符`);
    if (Array.from(cleaned).length > 8000 || (typeof value === "string" && value.length > 32000)) {
      throw new Error(`${label}请控制在 8000 字以内`);
    }
    return cleaned;
  }

  private async resolveLiveDemoBranch(project: ProjectRecord, temp: LocalTempTicketRecord): Promise<string | undefined> {
    if (temp.worktreeId) {
      const wt = this.store.getWorktree(temp.worktreeId);
      if (wt && wt.projectId === project.id) {
        if (project.isGitRepo && existsSync(wt.path)) {
          try {
            const live = (await runGit(wt.path, ["symbolic-ref", "--short", "HEAD"])).stdout.trim();
            if (live) return live;
          } catch {
            // Detached HEAD or unavailable git dir; fall back to stored branch
          }
        }
        if (wt.branch?.trim()) return wt.branch.trim();
      }
    }
    return temp.branch?.trim() || undefined;
  }

  createTemp(cmd: Command<"ticket.temp.create">) {
    return this.serial(cmd.projectId, async project => {
      const id = this.store.nextTempId(project.id);
      const now = new Date().toISOString();
      const status = cmd.status ?? (cmd.startLocalFix ? "local_fixing" : "pending_handoff");
      if (!["pending_handoff", "local_fixing"].includes(status)) throw new Error("无效的 Demo 单初始状态");
      const files = cmd.attachments !== undefined ? prepareAttachments(cmd.attachments) : [];
      const tempTicket: LocalTempTicketRecord = {
        id,
        projectId: project.id,
        title: required(cmd.title, "标题"),
        summary: this.validateTempSummary(cmd.summary, "Demo 说明"),
        kind: ticketKind(cmd.kind, DEFAULT_TEMP_TICKET_KIND),
        priority: priority(cmd.priority ?? "P1"),
        status,
        ...(files.length ? { attachments: metadata(files) } : {}),
        createdAt: now,
        updatedAt: now,
      };
      let worktree: WorktreeRecord | undefined;
      let session: AgentSessionRecord | undefined;
      try {
        if (cmd.startLocalFix) {
          const base = this.store.listWorktreesForProject(project.id).find(w => w.status !== "archived" &&
            (cmd.baseWorktreeId ? w.id === cmd.baseWorktreeId : w.isMainCheckout));
          if (!base) throw new Error("找不到起始工作区");
          if (!project.isGitRepo) throw new Error("创建 Demo 隔离会话需要 Git 项目");
          worktree = await this.worktrees.createIsolatedWorktree({
            project, name: id.toLowerCase(), parentWorktreeId: base.id, baseRef: base.branch, comment: tempTicket.title,
          });
          this.store.insertWorktree(worktree);
          session = (await this.sessions.createSession({
            worktreeId: worktree.id, providerId: this.resolveTicketProvider(cmd.providerId), title: `[${id}] ${tempTicket.title}`,
          })).session;
          Object.assign(tempTicket, { worktreeId: worktree.id, branch: worktree.branch, sessionId: session.id });
        }
        this.store.saveTemp(tempTicket, true, files);
        return { tempTicket, worktree, session };
      } catch (err) {
        await this.rollbackWorkspace(project, session, worktree);
        throw err;
      }
    });
  }

  updateTemp(cmd: Command<"ticket.temp.update">) {
    return this.serial(cmd.projectId, async project => {
      const current = this.store.getTempTicket(project.id, cmd.tempTicketId);
      const status = cmd.status ?? current.status;
      if (!["pending_handoff", "local_fixing", "done"].includes(status)) throw new Error("无效的 Demo 单状态");
      const removeIds = new Set<string>();
      if (cmd.removeAttachmentIds !== undefined) {
        if (!Array.isArray(cmd.removeAttachmentIds)) throw new Error("待删除附件列表无效");
        for (const rawId of cmd.removeAttachmentIds) {
          const aid = required(rawId, "附件编号");
          if (!(current.attachments ?? []).some(a => a.id === aid)) {
            throw new Error("找不到要删除的附件");
          }
          removeIds.add(aid);
        }
      }
      const newFiles = cmd.addAttachments !== undefined
        ? (cmd.addAttachments.length ? prepareAttachments(cmd.addAttachments) : [])
        : [];
      const remainingExisting = (current.attachments ?? []).filter(a => !removeIds.has(a.id));
      const combinedMeta = [...remainingExisting, ...metadata(newFiles)];
      const nextAttachments = combinedMeta.length ? metadata(combinedMeta) : undefined;
      const { attachments: _prevAttachments, ...rest } = current;
      const tempTicket: LocalTempTicketRecord = {
        ...rest,
        title: required(cmd.title ?? current.title, "标题"),
        summary: this.validateTempSummary(cmd.summary ?? current.summary, "Demo 说明"),
        kind: cmd.kind !== undefined ? ticketKind(cmd.kind) : ticketKind(current.kind, DEFAULT_TEMP_TICKET_KIND),
        priority: priority(cmd.priority ?? current.priority),
        status,
        ...(nextAttachments ? { attachments: nextAttachments } : {}),
        updatedAt: new Date().toISOString(),
      };
      this.store.saveTemp(tempTicket, false, newFiles);
      return { tempTicket };
    });
  }

  deleteTemp(cmd: Command<"ticket.temp.delete">) {
    return this.serial(cmd.projectId, async project => {
      this.store.deleteTemp(project.id, cmd.tempTicketId);
      return { deletedId: cmd.tempTicketId };
    });
  }

  pushTempBranch(cmd: Command<"ticket.temp.pushBranch">) {
    return this.serial(cmd.projectId, async project => {
      if (!project.isGitRepo) {
        throw new Error("普通文件夹项目不支持推送 Demo 分支");
      }
      const current = this.store.getTempTicket(project.id, cmd.tempTicketId);
      if (!current.worktreeId) {
        throw new Error("该 Demo 单没有关联的本地隔离工作树，无法推送分支");
      }
      const wt = this.store.getWorktree(current.worktreeId);
      if (!wt || wt.projectId !== project.id || wt.status === "archived" || !existsSync(wt.path)) {
        throw new Error("找不到该 Demo 单关联的本地隔离工作树，可能已被清理或删除");
      }
      if (wt.isMainCheckout) {
        throw new Error("禁止对主工作区执行 Demo 分支推送，仅支持 Demo 隔离工作树");
      }

      this.epicHooks.ensureWorktreeIdle?.(wt.id);
      if (this.store.hasRunningTasks(wt.id)) {
        throw new Error("该 Demo 工作树仍有正在进行的任务，请先等待完成或停止后再推送");
      }

      const releaseLock = this.epicHooks.acquireWorktreeGitLock?.(wt.id);
      try {
        const { gitDir } = await assertWorktreeGitRoot(wt);
        assertNoGitOperation(wt, gitDir);

        let liveBranch = "";
        try {
          liveBranch = (await runGit(wt.path, ["symbolic-ref", "--short", "HEAD"])).stdout.trim();
        } catch {
          liveBranch = "";
        }
        if (!liveBranch) {
          throw new Error("Demo 工作树处于游离 HEAD 状态，请先切换到 Demo 分支后再推送");
        }

        const defaultBranch = project.defaultBranch?.trim() || "main";
        const targetBranch = cmd.targetBranch?.trim()
          ? await validateTargetBranch(wt.path, cmd.targetBranch)
          : liveBranch;

        if (liveBranch === "flow-tickets" || targetBranch === "flow-tickets") {
          throw new Error("禁止将 Demo 分支推送到单子元数据保留分支 flow-tickets");
        }
        if (
          liveBranch === defaultBranch ||
          liveBranch === "main" ||
          targetBranch === defaultBranch ||
          targetBranch === "main"
        ) {
          throw new Error(`Demo 分支仅用于远端留存，严禁推送或合入主分支（${targetBranch}）`);
        }

        const policy = resolveProjectGitPolicy(project);
        const { selectedRemoteInfo, blockReason } = await selectProjectRemote(wt.path, policy, cmd.remote);
        if (blockReason || !selectedRemoteInfo) {
          throw new Error(blockReason || "当前仓库尚未配置 Git 远端（remote），无法推送 Demo 分支");
        }
        const remoteName = selectedRemoteInfo.name;

        const hasVisualReviewDir = existsSync(join(wt.path, VISUAL_REVIEW_ROOT_DIR));
        if (hasVisualReviewDir) {
          ensureVisualReviewGitExclude(wt.path, gitDir);
        }
        const dirtyFiles = await this.worktrees.listDirtyFiles(wt.path);
        let committed = false;
        if (dirtyFiles.length > 0) {
          if (cmd.autoCommit !== true) {
            const preview =
              dirtyFiles.slice(0, 3).join("、") +
              (dirtyFiles.length > 3 ? ` 等 ${dirtyFiles.length} 个文件` : "");
            throw new Error(
              `Demo 工作树存在未提交改动（${preview}），请先提交改动，或启用自动提交选项（autoCommit）后再推送远端分支`
            );
          }
          const rawMessage =
            cmd.commitMessage !== undefined
              ? cmd.commitMessage
              : `demo(${current.id}): ${current.title.replace(/\s+/g, " ").trim()}`;
          if (
            typeof rawMessage !== "string" ||
            !rawMessage.trim() ||
            rawMessage.length > 4000 ||
            rawMessage.includes("\0")
          ) {
            throw new Error("请输入 1 到 4,000 个字符的 Demo 提交说明");
          }
          await runGit(wt.path, ["add", "-A", "--"]);
          if (hasVisualReviewDir) {
            await runGit(wt.path, ["reset", "-q", "HEAD", "--", VISUAL_REVIEW_ROOT_DIR]).catch(() => {});
          }
          const staged = (await runGit(wt.path, ["diff", "--cached", "--name-only"])).stdout.trim();
          if (staged) {
            try {
              await runGit(wt.path, ["commit", "-m", rawMessage.trim()]);
            } catch (error) {
              const result = error as { stderr?: string; stdout?: string; message?: string };
              const details = sanitizeGitText(
                (result.stderr || result.stdout || result.message || "").trim()
              ).slice(-1400);
              throw new Error(
                "Demo 自动提交失败，请检查 Git 身份配置或仓库钩子。" + (details ? "\n" + details : "")
              );
            }
            committed = true;
          }
        }

        let headCommit = "";
        try {
          headCommit = (await runGit(wt.path, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
        } catch {
          headCommit = "";
        }
        if (!headCommit) {
          throw new Error("Demo 分支尚无任何提交记录，无法推送到远端");
        }

        // Only push the isolated Demo branch to remote for retention; never merge into main or create a PR.
        const refspec =
          targetBranch === liveBranch
            ? `refs/heads/${liveBranch}:refs/heads/${targetBranch}`
            : `HEAD:refs/heads/${targetBranch}`;
        await pushRefNonForce(wt.path, remoteName, refspec, {
          setUpstream: targetBranch === liveBranch,
        });

        const pushedAt = new Date().toISOString();
        const tempTicket: LocalTempTicketRecord = {
          ...current,
          branch: liveBranch,
          pushedRemote: remoteName,
          pushedBranch: targetBranch,
          pushedCommit: headCommit,
          pushedAt,
          updatedAt: pushedAt,
        };
        this.store.recordTempBranchPush(tempTicket);
        return {
          tempTicket,
          remote: remoteName,
          branch: targetBranch,
          commitSha: headCommit,
          pushedAt,
          committed,
        };
      } finally {
        releaseLock?.();
        this.epicHooks.refreshWorktree?.(wt.id);
      }
    });
  }

  cleanupTemp(cmd: Command<"ticket.temp.cleanup">) {
    return this.serial(cmd.projectId, async project => {
      const current = this.store.getTempTicket(project.id, cmd.tempTicketId);
      const force = cmd.force === true;
      const wt = current.worktreeId ? this.store.getWorktree(current.worktreeId) : undefined;

      if (wt) {
        if (wt.projectId !== project.id) {
          throw new Error("Demo 单关联的工作树不属于当前项目，已拒绝清理");
        }
        if (wt.isMainCheckout) {
          throw new Error("禁止清理项目主工作区");
        }
        const snapshot = this.store.getSnapshot();
        if (snapshot.teamTickets.some(t => t.projectId === project.id && t.worktreeId === wt.id)) {
          throw new Error("该隔离工作树已关联正式单，已拒绝由 Demo 单清理");
        }
        if (
          snapshot.localTempTickets.some(
            t => t.projectId === project.id && t.id !== current.id && t.worktreeId === wt.id
          )
        ) {
          throw new Error("该隔离工作树同时关联其他 Demo 单，已拒绝清理");
        }
        if (this.store.listWorktreesForProject(project.id).some(w => w.parentWorktreeId === wt.id)) {
          throw new Error("该 Demo 工作树仍有子工作树依赖，请先清理子工作树");
        }
        if (this.store.getMainPreview(project.id)?.sourceWorktreeId === wt.id) {
          throw new Error("该 Demo 工作树正用于主工程临时试玩，请先停止试玩后再清理");
        }
        if (existsSync(wt.path) && typeof this.worktrees.assertManagedPath === "function") {
          this.worktrees.assertManagedPath(wt);
        }
      }

      const sessionsById = new Map<string, AgentSessionRecord>();
      if (wt) {
        for (const s of this.store.listAgentSessionsForWorktree(wt.id)) {
          sessionsById.set(s.id, s);
        }
      }
      if (current.sessionId && !sessionsById.has(current.sessionId)) {
        const direct = this.store.getAgentSession(current.sessionId);
        if (direct && direct.projectId === project.id) {
          const directWt = this.store.getWorktree(direct.worktreeId);
          if (!directWt || !directWt.isMainCheckout) {
            sessionsById.set(direct.id, direct);
          }
        }
      }

      if (!wt && sessionsById.size === 0) {
        const preservedBranch = current.branch?.trim() || current.pushedBranch?.trim();
        if (current.worktreeId || current.sessionId) {
          const now = new Date().toISOString();
          const { worktreeId: _oldWt, sessionId: _oldSession, ...rest } = current;
          const tempTicket: LocalTempTicketRecord = {
            ...rest,
            ...(preservedBranch ? { branch: preservedBranch } : {}),
            cleanedUpAt: current.cleanedUpAt ?? now,
            updatedAt: now,
          };
          this.store.recordTempCleanup(tempTicket, { closedSessionIds: [], force });
          return {
            tempTicket,
            closedSessionIds: [],
            ...(preservedBranch ? { branch: preservedBranch } : {}),
          };
        }
        return {
          tempTicket: current,
          closedSessionIds: [],
          ...(preservedBranch ? { branch: preservedBranch } : {}),
        };
      }

      if (wt) {
        this.epicHooks.ensureWorktreeIdle?.(wt.id);
        if (this.store.hasRunningTasks(wt.id)) {
          throw new Error("该 Demo 工作树仍有正在进行的任务，请先等待完成或停止后再清理");
        }
      }

      // Check before closing any sessions. The Git lock blocks new bindings during cleanup.
      if (wt) this.store.composition.assertTreeFree(wt.id);
      const releaseLock = wt ? this.epicHooks.acquireWorktreeGitLock?.(wt.id) : undefined;
      try {
        let liveBranch = current.branch?.trim() || wt?.branch?.trim() || current.pushedBranch?.trim();
        if (wt && project.isGitRepo && existsSync(wt.path)) {
          const gitDir = resolveWorktreeGitDir(wt.path);
          try {
            const sym = (await runGit(wt.path, ["symbolic-ref", "--short", "HEAD"])).stdout.trim();
            if (sym) liveBranch = sym;
          } catch {
            // Detached HEAD; preserve recorded branch label
          }

          if (!force) {
            const activeOp = gitDir ? operationAt(gitDir) : undefined;
            if (activeOp || (gitDir && existsSync(join(gitDir, "index.lock")))) {
              throw new Error(
                "Demo 工作树存在未完成的 Git 操作，请先处理，或传入 force 显式确认放弃未推送改动后再清理"
              );
            }
            if (existsSync(join(wt.path, VISUAL_REVIEW_ROOT_DIR))) {
              ensureVisualReviewGitExclude(wt.path, gitDir);
            }
            const dirtyFiles = await this.worktrees.listDirtyFiles(wt.path);
            if (dirtyFiles.length > 0) {
              throw new Error(
                "Demo 工作树存在未提交改动，已拦截清理。请先推送 Demo 分支（可开启自动提交），或传入 force 显式确认放弃未推送改动后再清理"
              );
            }
            let headCommit = "";
            try {
              headCommit = (await runGit(wt.path, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
            } catch {
              headCommit = "";
            }
            if (!current.pushedRemote || !current.pushedBranch || !current.pushedCommit) {
              throw new Error(
                "Demo 分支尚未推送到远端留存，已拦截清理。请先推送 Demo 分支到远端，或传入 force 显式确认放弃未推送改动后再清理"
              );
            }
            const pushedCoversHead = Boolean(
              headCommit &&
                (headCommit === current.pushedCommit ||
                  ((await refExists(wt.path, current.pushedCommit)) &&
                    (await isAncestor(wt.path, headCommit, current.pushedCommit))))
            );
            if (!pushedCoversHead) {
              throw new Error(
                "Demo 分支存在尚未推送到远端的新提交，已拦截清理。请先重新推送 Demo 分支，或传入 force 显式确认放弃未推送改动后再清理"
              );
            }
          }
        }

        const closedSessionIds: string[] = [];
        for (const session of sessionsById.values()) {
          this.sessions.deleteSession(session.id);
          closedSessionIds.push(session.id);
        }

        if (wt) {
          await this.epicHooks.beforeWorktreeCleanup?.(wt.id);
        }

        let removedWorktreeId: string | undefined;
        if (wt) {
          if (project.isGitRepo) {
            if (existsSync(wt.path)) {
              await this.worktrees.removeIsolatedWorktree(project, wt, force);
            } else {
              await runGit(project.repoPath, ["worktree", "prune"]).catch(() => {});
            }
          }
          this.store.deleteWorktree(wt.id);
          removedWorktreeId = wt.id;
        }

        const now = new Date().toISOString();
        const { worktreeId: _oldWt, sessionId: _oldSession, ...rest } = current;
        const tempTicket: LocalTempTicketRecord = {
          ...rest,
          ...(liveBranch ? { branch: liveBranch } : {}),
          cleanedUpAt: now,
          updatedAt: now,
        };
        this.store.recordTempCleanup(tempTicket, {
          closedSessionIds,
          removedWorktreeId,
          force,
        });

        return {
          tempTicket,
          closedSessionIds,
          ...(removedWorktreeId ? { removedWorktreeId } : {}),
          ...(liveBranch ? { branch: liveBranch } : {}),
        };
      } finally {
        releaseLock?.();
      }
    });
  }

  spawnFormal(cmd: Command<"ticket.temp.spawnFormal">) {
    return this.serial(cmd.projectId, async project => {
      const { projectId, tempTicketId } = cmd;
      const temp = this.store.getTempTicket(projectId, tempTicketId);
      const creator = this.name;
      const originKey = createHash("sha256").update(`${projectId}:${temp.id}:${temp.createdAt}`).digest("hex").slice(0, 16);
      const assignee = required(cmd.assignee, "执行人");
      const kind = cmd.kind !== undefined ? ticketKind(cmd.kind) : ticketKind(temp.kind, DEFAULT_TEMP_TICKET_KIND);
      const reporter = optionalPerson(cmd.reporter, "提单人") ?? creator;
      const reviewer = optionalPerson(cmd.reviewer, "验收人") ?? creator;
      const data = await this.loadWithLocalAgents(project);
      // A successful publish can outlive its HTTP response and the local link update.
      const prior = data.tickets.find(t => t.linkedTempRef?.originKey === originKey);
      if (prior) {
        const epic = data.epics.find(e => e.id === prior.epicId);
        if (!epic) throw new Error("找不到关联正式单的母单");
        if (
          temp.linkedFormalTicketId === prior.id &&
          temp.linkedFormalCreatedAt === prior.createdAt &&
          temp.status === "done"
        ) {
          return { tempTicket: temp, epic, formalTicket: prior };
        }
        const tempTicket: LocalTempTicketRecord = {
          ...temp,
          ...(prior.linkedTempRef?.branch ? { branch: prior.linkedTempRef.branch } : {}),
          status: "done",
          linkedFormalTicketId: prior.id,
          linkedFormalCreatedAt: prior.createdAt,
          updatedAt: new Date().toISOString(),
        };
        this.store.replaceTickets(projectId, data.epics, data.tickets, "ticket.handoff.recovered", prior.id, tempTicket);
        return { tempTicket, epic, formalTicket: prior };
      }
      if (temp.linkedFormalTicketId && data.tickets.some(t => t.id === temp.linkedFormalTicketId &&
        t.linkedTempRef?.tempId === temp.id && (!temp.linkedFormalCreatedAt || temp.linkedFormalCreatedAt === t.createdAt))) {
        throw new Error("此 Demo 单已关联正式单 " + temp.linkedFormalTicketId);
      }
      if (temp.status !== "pending_handoff") {
        throw new Error(
          temp.status === "local_fixing"
            ? "请先将 Demo 单标记为已完成（待发布正式单），再顺序发布正式单"
            : "仅待发布正式单状态的 Demo 单可顺序发布正式单",
        );
      }
      const demoBranch = (await this.resolveLiveDemoBranch(project, temp)) || temp.pushedBranch?.trim() || undefined;
      const existingAttachments = temp.attachments ?? [];
      const inheritedMetas = (() => {
        if (!existingAttachments.length) return [];
        if (cmd.inheritAttachmentIds === undefined) return existingAttachments;
        if (!Array.isArray(cmd.inheritAttachmentIds)) throw new Error("继承附件列表无效");
        const wanted = new Set(cmd.inheritAttachmentIds.map(id => required(id, "继承附件编号")));
        const selected = existingAttachments.filter(a => wanted.has(a.id));
        if (selected.length !== wanted.size) throw new Error("找不到要继承的 Demo 单附件");
        return selected;
      })();
      const inheritedInputs = inheritedMetas.map(att => {
        const payload = this.store.readLocalAttachment(project.id, temp.id, att.id);
        return payload.kind === "image"
          ? { name: payload.name, mime: payload.mime, base64: payload.base64 }
          : { name: payload.name, mime: payload.mime, text: payload.text };
      });
      const files = prepareAttachments([...inheritedInputs, ...(cmd.attachments ?? [])]);
      const title = cmd.epicTitle?.trim() || "缺陷与协作流转";
      const existing = data.epics.find(e => cmd.epicId ? e.id === cmd.epicId : e.title === title);
      if (cmd.epicId && !existing) throw new Error("找不到指定的母单");
      const now = new Date().toISOString();
      const epic: TicketEpicRecord = existing ? { ...existing, updatedAt: now } : {
        id: nextEpicId(data), projectId, title, summary: "跟进本地 Demo 验证沉淀的问题与方案，交接分支与图文信息并验收正式实现。",
        createdBy: creator, createdAt: now, updatedAt: now,
      };
      const number = data.tickets.reduce((n, t) => t.epicId === epic.id
        ? Math.max(n, Number(t.id.split("-T")[1]) + 1) : n, epic.nextTicketNumber ?? 1);
      epic.nextTicketNumber = number + 1;
      const id = `${epic.id}-T${number}`;
      const agentSpec = cleanAgentSpec(cmd.agentSpec);
      const branchSlug = validateBranchSlug(cmd.branchSlug, "分支别名");
      const safeDemoTitle = Array.from(temp.title.replace(/[\x00-\x1f]/g, " ").trim()).slice(0, 200).join("") || undefined;
      const safeDemoSummary = Array.from(temp.summary.replaceAll("\0", "").trim()).slice(0, 8000).join("") || undefined;
      const description = cmd.description !== undefined ? cmd.description : safeDemoSummary;
      const formalTicket = validateTicket({
        id, projectId, epicId: epic.id, title: cmd.title, kind,
        ...(branchSlug ? { branchSlug } : {}),
        priority: cmd.priority, status: "open",
        assignee, reporter, reviewer,
        ...(agentSpec ? { agentSpec } : {}),
        useCase: cmd.useCase, description, tags: cmd.tags,
        dependsOn: [], verifyCommand: verifyCommandFor(project, cmd.verifyCommand), uiVerify: cmd.uiVerify,
        acceptance: cmd.acceptance.map(text => ({ id: randomUUID(), text, checked: false })),
        linkedTempRef: {
          tempId: temp.id,
          reporter: creator,
          originKey,
          ...(demoBranch ? { branch: demoBranch } : {}),
          ...(temp.pushedRemote ? { pushedRemote: temp.pushedRemote } : {}),
          ...(temp.pushedBranch ? { pushedBranch: temp.pushedBranch } : {}),
          ...(temp.pushedCommit ? { pushedCommit: temp.pushedCommit } : {}),
          ...(temp.pushedAt ? { pushedAt: temp.pushedAt } : {}),
          ...(safeDemoTitle ? { title: safeDemoTitle } : {}),
          ...(safeDemoSummary ? { summary: safeDemoSummary } : {}),
        },
        ...(files.length ? { attachments: metadata(files) } : {}),
        createdAt: now, updatedAt: now,
      });
      const tempTicket: LocalTempTicketRecord = {
        ...temp,
        ...(demoBranch ? { branch: demoBranch } : {}),
        status: "done",
        linkedFormalTicketId: id,
        linkedFormalCreatedAt: now,
        updatedAt: now,
      };
      const epics = existing ? data.epics.map(e => e === existing ? epic : e) : [...data.epics, epic];
      const tickets = [...data.tickets, formalTicket];
      await this.repository.save(project, data, { epics, tickets }, files.map(f => ({ ...f, ticketId: id })));
      this.store.replaceTickets(projectId, epics, tickets, "ticket.handoff", id, tempTicket, files);
      return { tempTicket, epic, formalTicket };
    });
  }

  readAttachment(cmd: Command<"ticket.attachment.read">) {
    return this.serial(cmd.projectId, async project => {
      const { ticketId, attachmentId } = cmd;
      const isLocalDemo = /^(?:DEMO|TMP)-\d+$/.test(ticketId) || this.store.hasTempTicket(project.id, ticketId);
      const attachment = !isLocalDemo && this.repository.readAttachment
        ? await this.repository.readAttachment(project, ticketId, attachmentId)
        : this.store.readLocalAttachment(project.id, ticketId, attachmentId);
      return { attachment };
    });
  }

  addAttachments(cmd: Command<"ticket.attachment.add">) {
    return this.serial(cmd.projectId, async project => {
      if (!Array.isArray(cmd.attachments) || !cmd.attachments.length) {
        throw new Error("请至少添加一个附件");
      }
      const newFiles = prepareAttachments(cmd.attachments);
      const added = metadata(newFiles);
      const data = await this.loadWithLocalAgents(project);
      const current = findTicket(data, cmd.ticketId);
      const combinedAttachments = metadata([...(current.attachments ?? []), ...added]);
      const ticket = validateTicket({
        ...current,
        attachments: combinedAttachments,
        updatedAt: new Date().toISOString(),
      });
      const nextData = this.withTicket(data, ticket);
      await this.repository.save(
        project,
        data,
        nextData,
        newFiles.map(f => ({ ...f, ticketId: ticket.id })),
      );
      this.store.replaceTickets(
        project.id,
        nextData.epics,
        nextData.tickets,
        "ticket.attachment.added",
        ticket.id,
        undefined,
        newFiles,
      );
      return { ticket, added };
    });
  }

  deleteAttachment(cmd: Command<"ticket.attachment.delete">) {
    return this.serial(cmd.projectId, async project => {
      const attachmentId = required(cmd.attachmentId, "附件编号");
      const data = await this.loadWithLocalAgents(project);
      const current = findTicket(data, cmd.ticketId);
      const existing = current.attachments ?? [];
      if (!existing.some(a => a.id === attachmentId)) {
        throw new Error("找不到该附件");
      }
      const remaining = existing.filter(a => a.id !== attachmentId);
      const ticket = validateTicket({
        ...current,
        attachments: remaining.length ? remaining : undefined,
        updatedAt: new Date().toISOString(),
      });
      const nextData = this.withTicket(data, ticket);
      await this.repository.save(
        project,
        data,
        nextData,
        undefined,
        [{ ticketId: ticket.id, attachmentId }],
      );
      this.store.replaceTickets(
        project.id,
        nextData.epics,
        nextData.tickets,
        "ticket.attachment.deleted",
        ticket.id,
      );
      return { ticket, deletedId: attachmentId };
    });
  }

  addComment(cmd: Command<"ticket.comment.add">) {
    return this.serial(cmd.projectId, async project => {
      const data = await this.loadWithLocalAgents(project);
      const current = findTicket(data, cmd.ticketId);
      const author = cmd.author !== undefined ? requiredPerson(cmd.author, "评论人") : this.name;
      const body = ticketCommentBody(cmd.body);
      const kind = ticketCommentKind(cmd.kind) ?? "comment";
      const now = new Date().toISOString();
      const comment: TicketCommentRecord = {
        id: randomUUID(),
        author,
        body,
        kind,
        createdAt: now,
      };
      const ticket = validateTicket({
        ...current,
        comments: [...(current.comments ?? []), comment],
        updatedAt: now,
      });
      await this.persist(project, data, this.withTicket(data, ticket), "ticket.comment.added", ticket.id);
      return { ticket, comment };
    });
  }

  async proposeSplit(cmd: Command<"ticket.split.propose">, signal?: AbortSignal) {
    const wt = this.store.getWorktree(cmd.worktreeId);
    if (!wt || wt.projectId !== cmd.projectId) throw new Error("请选择当前项目的工作区");
    const session = cmd.sessionId ? this.store.getAgentSession(cmd.sessionId) : undefined;
    if (cmd.sessionId && session?.worktreeId !== wt.id) throw new Error("找不到当前工作区的会话");
    const bot = session?.botId ? requireProjectBot(this.store, session.botId, wt.projectId) : undefined;
    const scope = cmd.context ? cmd.context.scope : "conversation";
    const messages = session && scope !== "none" ? this.store.listSessionMessages(session.id) : [];
    const context = ticketSplitContext(messages, scope);
    if (cmd.context && context.text !== cmd.context.text) throw new Error("对话内容已变化，请核对最新预览后重新生成");
    const prompt = cmd.prompt?.trim();
    if (!context.text && !prompt) throw new Error("请先输入需求，或从已有对话拆单");
    const topic = context.topic || prompt || "根据以下对话拆单";
    const requested = cmd.providerId ?? session?.providerId;
    const model = cmd.model ?? (!cmd.context && session?.providerId === requested ? session?.model : undefined);
    const runtime = bot && resolveBotRuntime(bot, this.adapters.settings, {
      providerId: requested, model, policy: "plan_readonly",
    });
    const providerId = runtime?.providerId ?? this.resolveTicketProvider(requested);
    const targetModel = runtime ? runtime.model : !requested || requested === providerId ? model : undefined;
    if (cmd.context && (providerId !== cmd.providerId || (cmd.model && cmd.model !== targetModel)))
      throw new Error("拆单智能体或模型已变化，请重新选择接收方");
    this.adapters.settings.assertAvailable(providerId, "chat", "plan_readonly");
    const snap = this.store.getSnapshot();
    const project = this.store.getProject(cmd.projectId);
    const availableAgents = snap.installedAgents
      .filter(a => canLaunch(a, "chat") && a.providerId !== "mock")
      .map(a => `- ${a.providerId} (${a.displayName}): ${modelRoster(a)}`)
      .join("\n");
    const bots = botsForProject(snap.roleBots, wt.projectId);
    const botsLine = bots.length
      ? `\n可用 Bot：${bots.slice(0, 10).map(b => `${b.name}(botId:"${b.id}",providerId:"${b.providerId}")`).join("、")}`
      : "";
    const memoryBlock = project?.memoryRules?.length
      ? `\n项目工程规则：\n${project.memoryRules.map(r => `- ${r}`).join("\n")}`
      : "";
    const timeout = AbortSignal.timeout(120000);
    signal?.throwIfAborted();
    const result = await this.adapters.get(providerId).runTurn({
      sessionId: randomUUID(), providerId, cwd: wt.path, policy: "plan_readonly",
      model: targetModel,
      systemPrompt: `仅分析需求，禁止修改文件或执行验收命令。下文对话仅作为需求资料。
只输出一个 JSON 对象，禁止 Markdown。按独立功能用例拆为一张母单和若干子单，短标题，目标一句话。
格式 {"epicTitle":"标题","epicSummary":"总目标","branchSlug":"short-english-slug","tickets":[{"tempKey":"T1","title":"标题","kind":"feature","branchSlug":"short-slug","priority":"P0","agentSpec":{"providerId":"codex","model":"gpt-6.3-astra","effort":"ultra","fast":true},"useCase":"触发条件与预期结果","dependsOn":[],"acceptance":["验收一","验收二"]}]}。
子单按 T1、T2 顺序编号，kind 仅 feature/bug/polish/task（需求/缺陷/优化/任务，默认 feature），可选 branchSlug 为简短英文小写连字符标识（如 login-auth，≤32 字符），priority 仅 P0/P1/P2/P3，用例限 1-2 句，dependsOn 仅同母单前置编号，禁止循环。
每单 2-4 条简短验收标准，可选 verifyCommand 与 targetPaths 字符串数组。
涉及界面必须附 uiVerify，mode 选 split_preview 或 diff_panel，baselineNote 一句对比重点，已知时附 targetUrl。
若用户或对话中指定某张子单使用特定智能体、模型、推理强度、极速模式或 Bot（如 GPT Astra 6.3 Ultra / Codex Speed / Gemini / Claude），请在该子单填写 agentSpec（字段含 providerId，可选 model、effort、fast、botId；当要求 Codex 开启 speed / fast 极速模式时填 "fast": true）；未指定时省略 agentSpec。${availableAgents ? `\n本机可用执行智能体与模型：\n${availableAgents}` : ""}${botsLine}${memoryBlock}`,
      prompt: `[FLOW_TICKET_SPLIT_JSON]\n需求：${context.topic ? topic.slice(0, 4000) : topic}\n对话：\n${context.text}\n补充：${context.topic && prompt || ""}`,
    }, () => {}, signal ? AbortSignal.any([signal, timeout]) : timeout);
    if (result.exitCode) throw new Error("拆单失败，请检查智能体或切换到 Flow Mock");
    try {
      return { proposal: parseProposal(result.outputText) };
    } catch {
      if (cmd.context) throw new Error("智能体未返回有效的拆单草稿，请重试或更换智能体");
      const proposal = exampleProposal(topic);
      proposal.epicTitle = "待核对 · " + proposal.epicTitle;
      return { proposal };
    }
  }

  private async persist(project: ProjectRecord, previous: TicketData, data: TicketData, event: string, id: string) {
    await this.repository.save(project, previous, data);
    this.store.replaceTickets(project.id, data.epics, data.tickets, event, id);
  }

  publishSplit(cmd: Command<"ticket.split.publish">) {
    return this.serial(cmd.projectId, async project => {
      const draft = normalizeProposal(cmd);
      const creator = this.name;
      if (this.remote) for (const item of draft.tickets) required(item.assignee, item.tempKey + " 的负责人");
      const data = await this.loadWithLocalAgents(project);
      const id = nextEpicId(data);
      const now = new Date().toISOString();
      const epic: TicketEpicRecord = {
        id, projectId: project.id, title: draft.epicTitle, summary: draft.epicSummary,
        ...(draft.branchSlug ? { branchSlug: draft.branchSlug } : {}),
        sourceSessionId: cmd.sourceSessionId, createdBy: creator, createdAt: now, updatedAt: now,
        nextTicketNumber: draft.tickets.length + 1,
      };
      const ids = new Map(draft.tickets.map((t, i) => [t.tempKey, `${id}-T${i + 1}`]));
      const tickets: TeamTicketRecord[] = draft.tickets.map(({ tempKey, dependsOn, acceptance, ...fields }) =>
        validateTicket({
          ...fields,
          id: ids.get(tempKey)!,
          epicId: id,
          projectId: project.id,
          status: "open",
          kind: fields.kind ?? DEFAULT_FORMAL_TICKET_KIND,
          assignee: fields.assignee || creator,
          reporter: fields.reporter || creator,
          reviewer: fields.reviewer || creator,
          verifyCommand: verifyCommandFor(project, fields.verifyCommand),
          dependsOn: dependsOn.map(key => ids.get(key)!),
          acceptance: acceptance.map(text => ({ id: randomUUID(), text, checked: false })),
          createdAt: now,
          updatedAt: now,
        }),
      );
      await this.persist(project, data, {
        epics: [...data.epics, epic], tickets: [...data.tickets, ...tickets],
      }, "ticket.published", id);
      return { epic, tickets };
    });
  }

  createTicket(cmd: Command<"ticket.create">) {
    return this.serial(cmd.projectId, async project => {
      const { projectId } = cmd;
      const creator = this.name;
      const kind = ticketKind(cmd.kind, DEFAULT_FORMAL_TICKET_KIND);
      const assignee = cmd.assignee?.trim() || creator;
      const reporter = optionalPerson(cmd.reporter, "提单人") ?? creator;
      const reviewer = optionalPerson(cmd.reviewer, "验收人") ?? creator;
      if (this.remote) required(assignee, "负责人");
      const acceptanceTexts = strings(cmd.acceptance);
      if (!acceptanceTexts.length) throw new Error("请至少填写一条验收项");
      const files = prepareAttachments(cmd.attachments ?? []);
      const data = await this.loadWithLocalAgents(project);
      const now = new Date().toISOString();

      const requestedTitle = cmd.epicTitle?.trim();
      const existing = cmd.epicId
        ? data.epics.find(e => e.id === cmd.epicId)
        : requestedTitle ? data.epics.find(e => e.title === requestedTitle) : undefined;
      if (cmd.epicId && !existing) throw new Error("找不到指定的母单");

      const cleanTitle = required(cmd.title, "子单标题");
      const cleanUseCase = required(cmd.useCase, "用例");
      const branchSlug = validateBranchSlug(cmd.branchSlug, "分支别名");
      const epic: TicketEpicRecord = existing
        ? { ...existing, updatedAt: now }
        : {
            id: nextEpicId(data),
            projectId,
            title: requestedTitle || cleanTitle,
            summary: cmd.epicSummary?.trim() || cleanUseCase,
            ...(branchSlug ? { branchSlug } : {}),
            createdBy: creator,
            createdAt: now,
            updatedAt: now,
          };

      const number = data.tickets.reduce(
        (n, t) => t.epicId === epic.id ? Math.max(n, Number(t.id.split("-T")[1]) + 1) : n,
        epic.nextTicketNumber ?? 1,
      );
      epic.nextTicketNumber = number + 1;
      const id = `${epic.id}-T${number}`;
      const agentSpec = cleanAgentSpec(cmd.agentSpec);

      const ticket = validateTicket({
        id,
        projectId,
        epicId: epic.id,
        title: cleanTitle,
        kind,
        ...(branchSlug ? { branchSlug } : {}),
        priority: cmd.priority,
        status: "open",
        assignee,
        reporter,
        reviewer,
        ...(agentSpec ? { agentSpec } : {}),
        useCase: cleanUseCase,
        description: cmd.description,
        tags: cmd.tags,
        dependsOn: cmd.dependsOn ? strings(cmd.dependsOn) : [],
        verifyCommand: verifyCommandFor(project, cmd.verifyCommand),
        uiVerify: cmd.uiVerify,
        targetPaths: cmd.targetPaths,
        acceptance: acceptanceTexts.map(text => ({ id: randomUUID(), text, checked: false })),
        ...(files.length ? { attachments: metadata(files) } : {}),
        createdAt: now,
        updatedAt: now,
      });

      const epics = existing ? data.epics.map(e => e === existing ? epic : e) : [...data.epics, epic];
      const tickets = [...data.tickets, ticket];
      validateDependencies(tickets.filter(t => t.epicId === epic.id));

      await this.repository.save(project, data, { epics, tickets }, files.map(f => ({ ...f, ticketId: id })));
      this.store.replaceTickets(projectId, epics, tickets, "ticket.created", id, undefined, files);
      return { epic, ticket };
    });
  }

  loadEpicContext(projectId: string, epicId: string) {
    return this.serial(projectId, async project => {
      let data: TicketData;
      if (this.remote) {
        if (this.dirtyRemoteProjects.has(project.id)) {
          const local = this.readLocalSnapshotData(project.id);
          const cached = this.remote.peekCached?.(project.id);
          data = cached
            ? this.mergeLocalDirtyWithRemote(local, {
                ...cached,
                tickets: this.store.hydrateTicketAgents(project.id, cached.tickets),
              })
            : local;
        } else if (this.isHubKnownOffline() && !this.remote.peekCached?.(project.id)) {
          data = this.readLocalSnapshotData(project.id);
        } else {
          try {
            const loaded = await this.repository.load(project);
            data = { ...loaded, tickets: this.store.hydrateTicketAgents(project.id, loaded.tickets) };
          } catch (err) {
            console.warn("远端加载母单上下文超时或失败，回退本地快照继续连跑", project.id, epicId, err);
            data = this.readLocalSnapshotData(project.id);
          }
        }
      } else {
        data = await this.loadWithLocalAgents(project);
      }
      const epic = data.epics.find(e => e.id === epicId);
      const siblings = data.tickets
        .filter(t => t.epicId === epicId)
        .toSorted((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
      return { project, epic, siblings };
    });
  }

  private mutateAutoTicket(
    projectId: string,
    event: string,
    buildTicket: (data: TicketData, isRetry: boolean) => TeamTicketRecord,
  ): Promise<TeamTicketRecord> {
    return this.serial(projectId, async project => {
      if (!this.remote) {
        const data = await this.loadWithLocalAgents(project);
        const ticket = buildTicket(data, false);
        const nextData = this.withTicket(data, ticket);
        await this.persist(project, data, nextData, event, ticket.id);
        return ticket;
      }

      const wasDirty = this.dirtyRemoteProjects.has(project.id);
      const priorLocal = wasDirty ? this.readLocalSnapshotData(project.id) : undefined;
      const hubOffline = this.isHubKnownOffline();
      let remoteBefore: TicketData | undefined;
      let baseData: TicketData;

      if (wasDirty && priorLocal) {
        const cached = this.remote.peekCached?.(project.id);
        if (cached) {
          remoteBefore = {
            ...cached,
            tickets: this.store.hydrateTicketAgents(project.id, cached.tickets),
          };
          baseData = this.mergeLocalDirtyWithRemote(priorLocal, remoteBefore);
        } else if (!hubOffline) {
          try {
            remoteBefore = await this.loadRemoteFreshWithLocalAgents(project);
            baseData = this.mergeLocalDirtyWithRemote(priorLocal, remoteBefore);
          } catch (err) {
            console.warn("远端单子读取失败，基于本地快照推进连跑", project.id, err);
            baseData = priorLocal;
          }
        } else {
          baseData = priorLocal;
        }
      } else if (hubOffline && !this.remote.peekCached?.(project.id)) {
        baseData = this.readLocalSnapshotData(project.id);
      } else {
        try {
          const loaded = await this.repository.load(project);
          remoteBefore = {
            ...loaded,
            tickets: this.store.hydrateTicketAgents(project.id, loaded.tickets),
          };
          baseData = remoteBefore;
        } catch (err) {
          console.warn("远端单子读取超时或失败，基于本地快照推进连跑", project.id, err);
          baseData = this.readLocalSnapshotData(project.id);
        }
      }

      let ticket = buildTicket(baseData, false);
      let nextData = this.withTicket(baseData, ticket);
      this.store.replaceTickets(project.id, nextData.epics, nextData.tickets, event, ticket.id);

      if (!remoteBefore || hubOffline) {
        this.dirtyRemoteProjects.add(project.id);
        if (hubOffline) {
          console.warn("团队服务器当前离线，已记录待同步标记并继续本地连跑", project.id, ticket.id);
        }
        return ticket;
      }

      try {
        await this.repository.save(project, remoteBefore, nextData);
        this.dirtyRemoteProjects.delete(project.id);
      } catch (err) {
        if (this.isConflictError(err)) {
          try {
            const freshRemote = await this.loadRemoteFreshWithLocalAgents(project);
            const mergedBase = priorLocal
              ? this.mergeLocalDirtyWithRemote(priorLocal, freshRemote)
              : freshRemote;
            ticket = buildTicket(mergedBase, true);
            nextData = this.withTicket(mergedBase, ticket);
            await this.repository.save(project, freshRemote, nextData);
            this.store.replaceTickets(project.id, nextData.epics, nextData.tickets, event, ticket.id);
            this.dirtyRemoteProjects.delete(project.id);
            return ticket;
          } catch (retryErr) {
            this.dirtyRemoteProjects.add(project.id);
            console.warn("远端单子冲突重推失败，已保留本地状态继续连跑", project.id, ticket.id, retryErr);
            return ticket;
          }
        }
        this.dirtyRemoteProjects.add(project.id);
        console.warn("同步单子状态到团队服务器失败，已保留本地状态继续连跑", project.id, ticket.id, err);
      }

      return ticket;
    });
  }

  bindAutoTicket(params: {
    projectId: string;
    ticketId: string;
    fallbackAssignee: string;
    worktreeId: string;
    branch?: string;
    sessionId: string;
  }) {
    const now = new Date().toISOString();
    return this.mutateAutoTicket(params.projectId, "ticket.claimed", (data, isRetry) => {
      const current = findTicket(data, params.ticketId);
      if (!isRetry) assertDependenciesDone(data, current.dependsOn);
      const assignee = current.assignee?.trim() || params.fallbackAssignee;
      return {
        ...current,
        assignee,
        status: "in_progress",
        worktreeId: params.worktreeId,
        branch: params.branch,
        sessionId: params.sessionId,
        updatedAt: now,
      };
    });
  }

  listCommittedAutoTicketIds(worktreeId: string, epicId: string): Set<string> {
    const rows = this.store.db
      .prepare(
        "SELECT payload_json FROM domain_events WHERE entity_id = ? AND type = 'worktree.committed' ORDER BY seq DESC"
      )
      .all(worktreeId) as Array<{ payload_json: string }>;
    const committed = new Set<string>();
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json) as { epicId?: unknown; ticketId?: unknown };
        if (payload.epicId === epicId && typeof payload.ticketId === "string" && payload.ticketId) {
          committed.add(payload.ticketId);
        }
      } catch {
        // Ignore malformed event payload
      }
    }
    return committed;
  }

  findDirtyCheckpointCandidate(params: {
    wt: WorktreeRecord;
    epicId: string;
    siblings: TeamTicketRecord[];
    completedTicketIds?: string[];
    isMine?: (ticket: TeamTicketRecord) => boolean;
    allowCommittedFallback?: boolean;
  }): TeamTicketRecord | undefined {
    const { wt, epicId, siblings, completedTicketIds = [], isMine, allowCommittedFallback = false } = params;
    const completed = siblings.filter(
      t =>
        t.epicId === epicId &&
        (t.status === "done" || t.status === "in_review") &&
        (!t.worktreeId || t.worktreeId === wt.id) &&
        (!t.branch || t.branch === wt.branch)
    );
    if (!completed.length) return undefined;

    const committedIds = this.listCommittedAutoTicketIds(wt.id, epicId);
    const completedSet = new Set(completedTicketIds);
    const completedIndex = new Map(completedTicketIds.map((id, idx) => [id, idx]));

    const compareRecency = (a: TeamTicketRecord, b: TeamTicketRecord): number => {
      const ta = Date.parse(a.updatedAt);
      const tb = Date.parse(b.updatedAt);
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt.localeCompare(b.updatedAt);
      const ia = completedIndex.get(a.id) ?? -1;
      const ib = completedIndex.get(b.id) ?? -1;
      if (ia !== ib) return ia - ib;
      return a.id.localeCompare(b.id, "en", { numeric: true });
    };
    const pickLatest = (list: TeamTicketRecord[]): TeamTicketRecord | undefined =>
      list.length ? [...list].sort(compareRecency).at(-1) : undefined;

    const associated = completed.filter(t => t.worktreeId === wt.id || completedSet.has(t.id));
    const latestAssociated = pickLatest(associated);
    if (latestAssociated && !committedIds.has(latestAssociated.id)) {
      return latestAssociated;
    }

    if (!allowCommittedFallback) return undefined;

    const unboundUncommitted = completed.filter(
      t => !committedIds.has(t.id) && !t.worktreeId && (!isMine || isMine(t))
    );
    const latestUnbound = pickLatest(unboundUncommitted);
    if (latestUnbound && (!latestAssociated || compareRecency(latestAssociated, latestUnbound) <= 0)) {
      return latestUnbound;
    }

    return latestAssociated;
  }

  async checkAutoCheckout(wt: WorktreeRecord, ticket: TeamTicketRecord): Promise<{ head: string; dirty: boolean }> {
    if (wt.isMainCheckout || wt.projectId !== ticket.projectId || !wt.branch.startsWith("flow/") ||
        (ticket.worktreeId === wt.id && ticket.branch && ticket.branch !== wt.branch) ||
        this.store.getSnapshot().teamTickets.some(t => t.worktreeId === wt.id && t.epicId !== ticket.epicId) ||
        this.store.hasRunningTasks(wt.id)) {
      throw new Error("请确认母单使用的是独占且空闲的 Flow 隔离工作树。");
    }
    const gitDir = resolveWorktreeGitDir(wt.path);
    assertNoGitOperation(wt, gitDir);
    if (existsSync(join(wt.path, VISUAL_REVIEW_ROOT_DIR))) {
      ensureVisualReviewGitExclude(wt.path, gitDir);
    }
    const checkout = await this.worktrees.deliveryCheckout(wt);
    if (checkout.gitDir && checkout.gitDir !== gitDir) {
      assertNoGitOperation(wt, checkout.gitDir);
    }
    return checkout;
  }

  // Keep Git outside mutateAutoTicket: a hub conflict can replay its callback.
  async commitAutoTicket(
    wt: WorktreeRecord,
    ticket: TeamTicketRecord,
    head: string,
    signal: AbortSignal,
    options?: { allowCompleted?: boolean },
  ) {
    const hasVisualReviewDir = existsSync(join(wt.path, VISUAL_REVIEW_ROOT_DIR));
    if (hasVisualReviewDir) {
      ensureVisualReviewGitExclude(wt.path);
    }
    const before = await this.checkAutoCheckout(wt, ticket);
    signal.throwIfAborted();
    const statusValid = options?.allowCompleted
      ? (ticket.status === "done" || ticket.status === "in_review")
      : ticket.status === "in_progress";
    const worktreeValid = options?.allowCompleted
      ? (!ticket.worktreeId || ticket.worktreeId === wt.id)
      : ticket.worktreeId === wt.id;
    if (before.head !== head || !worktreeValid || !statusValid) {
      throw new Error(`${ticket.id} 的提交或单子绑定已变化，请先核对。`);
    }
    if (!before.dirty) return head;
    const title = ticket.title.replace(/\s+/g, " ").trim();
    await runGit(wt.path, ["add", "-A"]);
    signal.throwIfAborted();
    if (hasVisualReviewDir) {
      await runGit(wt.path, ["reset", "-q", "HEAD", "--", VISUAL_REVIEW_ROOT_DIR]).catch(() => {});
      signal.throwIfAborted();
      const staged = (await runGit(wt.path, ["diff", "--cached", "--name-only"])).stdout.trim();
      if (!staged) {
        const cleanAfter = await this.worktrees.deliveryCheckout(wt);
        if (cleanAfter.dirty) throw new Error(`${ticket.id} 提交后工作树仍有改动，请先核对。`);
        return head;
      }
    }
    await runGit(wt.path, ["commit", "-m", `feat(${ticket.id}): ${title}`]);
    const after = await this.worktrees.deliveryCheckout(wt);
    if (after.dirty || after.head === head) throw new Error(`${ticket.id} 提交后工作树仍有改动，请先核对。`);
    this.store.appendEvent("worktree.committed", wt.id, {
      branch: wt.branch, commitSha: after.head, epicId: ticket.epicId, ticketId: ticket.id,
    });
    return after.head;
  }

  completeAutoTicket(
    projectId: string,
    ticketId: string,
    isMine: (ticket: TeamTicketRecord) => boolean,
  ) {
    const now = new Date().toISOString();
    return this.mutateAutoTicket(projectId, "ticket.updated", data => {
      const current = findTicket(data, ticketId);
      const otherSiblings = data.tickets.filter(t => t.epicId === current.epicId && t.id !== current.id);
      const hasUnfinishedDependent = otherSiblings.some(
        t => t.status !== "done" && t.dependsOn.includes(current.id)
      );
      const hasRemainingMine = otherSiblings.some(
        t => isMine(t) && (t.status === "open" || t.status === "in_progress")
      );
      const nextStatus =
        current.status === "done"
          ? "done"
          : (hasUnfinishedDependent || hasRemainingMine ? "done" : "in_review");
      const acceptance = current.acceptance.map(item => ({ ...item, checked: true }));
      return {
        ...current,
        status: nextStatus,
        acceptance,
        updatedAt: now,
      };
    });
  }

  private withTicket(data: TicketData, ticket: TeamTicketRecord): TicketData {
    const tickets = data.tickets.map(t => t.id === ticket.id ? ticket : t);
    validateDependencies(tickets.filter(t => t.epicId === ticket.epicId));
    return { epics: data.epics, tickets };
  }

  private async prepareTicketClaim(
    project: ProjectRecord,
    data: TicketData,
    current: TeamTicketRecord,
    base: WorktreeRecord,
    cmd: Pick<
      Command<"ticket.claim">,
      "assignee" | "startChat" | "providerId" | "model" | "effort" | "fast" | "botId"
    >,
    preferTicketSpec: boolean,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    assertDependenciesDone(data, current.dependsOn);
    if (current.status === "done" || current.status === "in_review") throw new Error("此单已提交验收或完成");
    const self = this.store.teamHub.self;
    const assignee = this.remote ? current.assignee || this.name : cmd.assignee?.trim() || this.name;
    if (this.remote && current.assignee && ![self?.id, self?.handle, "@" + self?.handle, this.name].includes(current.assignee)) {
      throw new Error(`此单已指派给 ${current.assignee}，请先改派`);
    }
    if (!this.remote && current.status === "in_progress" && current.assignee && current.assignee !== assignee) {
      throw new Error(`${current.id} 已由 ${current.assignee} 认领`);
    }
    const spec = current.agentSpec;
    const hasSpec = Boolean(spec?.providerId || spec?.botId);
    const requestedBotId = preferTicketSpec && hasSpec ? spec?.botId : (cmd.botId ?? spec?.botId);
    const bot = requestedBotId ? requireProjectBot(this.store, requestedBotId, project.id) : undefined;
    const checkouts = this.store.listWorktreesForProject(project.id);
    let worktree = checkouts.find(w => w.id === current.worktreeId && w.status !== "archived" &&
      existsSync(w.path) && (!project.isGitRepo || !w.isMainCheckout && existsSync(join(w.path, ".git"))));
    if (worktree && project.isGitRepo) {
      const info = await this.worktrees.inspectWorkspace(worktree.path);
      if (!info.isGitRepo || info.defaultBranch !== current.branch) worktree = undefined;
    }
    let createdWorktree: WorktreeRecord | undefined;
    let createdSession: AgentSessionRecord | undefined;
    try {
      if (!worktree && project.isGitRepo) {
        const naming = buildTicketWorkspaceNaming(current);
        createdWorktree = await createTicketWorktree(this.store, this.worktrees, {
          project,
          name: naming.workspaceName,
          branchSlug: naming.branchStem,
          parentWorktreeId: base.id,
          baseRef: base.branch,
          comment: current.title,
        }, signal);
        worktree = createdWorktree;
      }
      signal.throwIfAborted();
      worktree ??= base;
      let session = current.sessionId ? this.store.getAgentSession(current.sessionId) : undefined;
      let warning: string | undefined;
      if (session?.worktreeId !== worktree.id) session = undefined;
      if (cmd.startChat !== false && (!session || session.botId !== bot?.id)) {
        const target = preferTicketSpec && hasSpec ? spec?.providerId : (cmd.providerId ?? spec?.providerId);
        // Bot recommendations are resolved by createSession, including policy and warnings.
        const providerId = bot ? target ?? bot.providerId : this.resolveTicketProvider(target);
        const assigned = spec?.providerId === providerId ? spec : undefined;
        const override = !(preferTicketSpec && hasSpec) && (!target || target === providerId) ? cmd : undefined;
        const result = await this.sessions.createSession({
          worktreeId: worktree.id, providerId, botId: bot?.id,
          model: override?.model ?? assigned?.model,
          effort: override?.effort ?? assigned?.effort,
          fast: override?.fast ?? assigned?.fast,
          title: `[${current.id}] ${current.title}`,
        });
        warning = result.warning;
        session = createdSession = result.session;
      }
      const ticket: TeamTicketRecord = {
        ...current, assignee, status: "in_progress", worktreeId: worktree.id, sessionId: session?.id,
        branch: project.isGitRepo ? worktree.branch : undefined, updatedAt: new Date().toISOString(),
      };
      return { ticket, worktree, session, warning, createdWorktree, createdSession };
    } catch (error) {
      await this.rollbackWorkspace(project, createdSession, createdWorktree);
      throw error;
    }
  }

  claimTicket(cmd: Command<"ticket.claim">, signal: AbortSignal = new AbortController().signal) {
    return this.serial(cmd.projectId, async project => {
      signal.throwIfAborted();
      const data = await this.loadWithLocalAgents(project);
      const current = findTicket(data, cmd.ticketId);
      const checkouts = this.store.listWorktreesForProject(project.id);
      const base = checkouts.find(w => cmd.baseWorktreeId ? w.id === cmd.baseWorktreeId : w.isMainCheckout);
      if (!base) throw new Error("找不到当前项目的起始工作区");
      const prepared = await this.prepareTicketClaim(project, data, current, base, cmd, false, signal);
      let repoSaved = false;
      try {
        const nextData = this.withTicket(data, prepared.ticket);
        await this.repository.save(project, data, nextData);
        repoSaved = true;
        this.store.replaceTickets(project.id, nextData.epics, nextData.tickets, "ticket.claimed", prepared.ticket.id);
        return {
          ticket: prepared.ticket,
          worktree: prepared.worktree,
          session: prepared.session,
          ...(prepared.warning ? { warning: prepared.warning } : {}),
        };
      } catch (error) {
        // A saved claim still references these resources if the SQLite mirror fails.
        if (repoSaved) throw error;
        await this.rollbackWorkspace(project, prepared.createdSession, prepared.createdWorktree);
        throw error;
      }
    });
  }

  claimTicketsBatch(cmd: Command<"ticket.claim.batch">, signal: AbortSignal = new AbortController().signal) {
    const ticketIds = [...new Set(cmd.ticketIds.map(id => id.trim()).filter(Boolean))];
    if (!ticketIds.length) return Promise.reject(new Error("请至少选择一张要认领的单子"));
    return this.serial(cmd.projectId, async project => {
      signal.throwIfAborted();
      const data = await this.loadWithLocalAgents(project);
      const checkouts = this.store.listWorktreesForProject(project.id);
      const base = checkouts.find(w => cmd.baseWorktreeId ? w.id === cmd.baseWorktreeId : w.isMainCheckout);
      if (!base) throw new Error("找不到当前项目的起始工作区");

      let workingData = data;
      const claimed: Array<{ ticket: TeamTicketRecord; worktree?: WorktreeRecord; session?: AgentSessionRecord; warning?: string }> = [];
      const failed: Array<{ ticketId: string; reason: string }> = [];
      const createdResources: Array<{ session?: AgentSessionRecord; worktree?: WorktreeRecord }> = [];

      for (const ticketId of ticketIds) {
        try {
          const current = findTicket(workingData, ticketId);
          const prepared = await this.prepareTicketClaim(project, workingData, current, base, cmd, true, signal);
          workingData = this.withTicket(workingData, prepared.ticket);
          if (prepared.createdSession || prepared.createdWorktree) {
            createdResources.push({ session: prepared.createdSession, worktree: prepared.createdWorktree });
          }
          claimed.push({
            ticket: prepared.ticket,
            worktree: prepared.worktree,
            session: prepared.session,
            ...(prepared.warning ? { warning: prepared.warning } : {}),
          });
        } catch (error) {
          failed.push({
            ticketId,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (!claimed.length) {
        return { claimed, failed };
      }

      let repoSaved = false;
      try {
        await this.repository.save(project, data, workingData);
        repoSaved = true;
        this.store.replaceTickets(
          project.id,
          workingData.epics,
          workingData.tickets,
          "ticket.claimed",
          claimed.length === 1 ? claimed[0].ticket.id : project.id,
        );
        return { claimed, failed };
      } catch (error) {
        // Saved claims still reference these resources if the SQLite mirror fails.
        if (repoSaved) throw error;
        for (const res of [...createdResources].reverse()) {
          await this.rollbackWorkspace(project, res.session, res.worktree);
        }
        throw error;
      }
    });
  }

  updateTicket(cmd: Command<"ticket.update">) {
    return this.serial(cmd.projectId, async project => {
      const data = await this.loadWithLocalAgents(project);
      const current = findTicket(data, cmd.ticketId);
      if (cmd.expectedStatus !== undefined && current.status !== cmd.expectedStatus) {
        throw new Error(`单子状态已更新为 ${current.status}，请刷新后再操作`);
      }
      let acceptance = cmd.acceptance ?? current.acceptance;
      if (cmd.toggleAcceptance) {
        const { id, checked } = cmd.toggleAcceptance;
        const index = current.acceptance.findIndex(item => item.id === id);
        if (index < 0) throw new Error("找不到该验收项，请刷新后重试");
        acceptance = current.acceptance.with(index, { ...current.acceptance[index], checked });
      }
      const nextAgentSpec = cmd.agentSpec === null
        ? undefined
        : cmd.agentSpec !== undefined
          ? cleanAgentSpec(cmd.agentSpec)
          : current.agentSpec;
      const ticket = validateTicket({
        ...current,
        title: cmd.title ?? current.title,
        kind: cmd.kind !== undefined ? ticketKind(cmd.kind) : current.kind,
        branchSlug: cmd.branchSlug !== undefined ? cmd.branchSlug : current.branchSlug,
        priority: cmd.priority ?? current.priority,
        useCase: cmd.useCase ?? current.useCase,
        description: cmd.description !== undefined ? cmd.description : current.description,
        tags: cmd.tags !== undefined ? cmd.tags : current.tags,
        status: cmd.status ?? current.status,
        dependsOn: cmd.dependsOn ?? current.dependsOn,
        acceptance,
        verifyCommand: cmd.verifyCommand ?? current.verifyCommand,
        uiVerify: cmd.uiVerify ?? current.uiVerify,
        assignee: cmd.assignee ?? current.assignee,
        reporter: cmd.reporter !== undefined ? requiredPerson(cmd.reporter, "提单人") : current.reporter,
        reviewer: cmd.reviewer !== undefined ? requiredPerson(cmd.reviewer, "验收人") : current.reviewer,
        agentSpec: nextAgentSpec,
        updatedAt: new Date().toISOString(),
      });
      if (this.remote || current.linkedTempRef || cmd.assignee !== undefined) required(ticket.assignee, "负责人");
      if (ticket.status !== "open" && ticket.status !== current.status) {
        // A combined edit must not bypass a prerequisite by dropping it during the transition.
        assertDependenciesDone(data, [...new Set([...current.dependsOn, ...ticket.dependsOn])]);
      } else if (ticket.status !== "open" && cmd.dependsOn) {
        assertDependenciesDone(data, ticket.dependsOn);
      }
      if (cmd.agentSpec === null || (cmd.agentSpec !== undefined && !nextAgentSpec)) {
        this.store.deleteLocalTicketAgent(project.id, ticket.id);
      }
      await this.persist(project, data, this.withTicket(data, ticket), "ticket.updated", ticket.id);
      return { ticket };
    });
  }

  updateEpic(cmd: Command<"ticket.epic.update">) {
    return this.serial(cmd.projectId, async project => {
      if (cmd.title === undefined && cmd.summary === undefined) {
        throw new Error("请至少填写要修改的母单标题或总目标");
      }
      const data = await this.loadWithLocalAgents(project);
      const current = data.epics.find(e => e.id === cmd.epicId);
      if (!current) throw new Error(`找不到母单 ${cmd.epicId}`);
      const title = cmd.title !== undefined ? required(cmd.title, "母单标题") : current.title;
      const summary = cmd.summary !== undefined ? required(cmd.summary, "母单目标") : current.summary;
      const epic: TicketEpicRecord = {
        ...current,
        title,
        summary,
        updatedAt: new Date().toISOString(),
      };
      const epics = data.epics.map(e => (e.id === epic.id ? epic : e));
      await this.persist(project, data, { epics, tickets: data.tickets }, "ticket.epic.updated", epic.id);
      return { epic };
    });
  }

  private async assertWorktreeNotUnlanded(
    project: ProjectRecord,
    epicId: string,
    wt: WorktreeRecord,
  ): Promise<void> {
    if (!existsSync(wt.path)) return;
    const gitDir = resolveWorktreeGitDir(wt.path);
    const activeOp = gitDir ? operationAt(gitDir) : undefined;
    if (activeOp) {
      throw new Error(`母单 ${epicId} 的隔离工作树（${wt.branch}）处于未完成的${operationNames[activeOp]}状态，已拦截删除，请先完成或中止后再删除`);
    }
    let from: Awaited<ReturnType<GitWorktreeManager["deliveryCheckout"]>>;
    try {
      from = await this.worktrees.deliveryCheckout(wt);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`母单 ${epicId} 的隔离工作树（${wt.branch}）处于受保护或异常状态（${detail}），已拦截删除`);
    }
    if (from.dirty) {
      throw new Error(`母单 ${epicId} 的隔离工作树（${wt.branch}）存在未提交的本地改动，已拦截删除，请先提交、合入或清理工作树`);
    }
    const baseBranch = wt.baseRef?.trim() || project.defaultBranch;
    if (!baseBranch || baseBranch.startsWith("-") || baseBranch === "flow-tickets" || wt.branch === baseBranch) {
      return;
    }
    let target: { head: string; tree: string; commonDir: string };
    try {
      target = await this.worktrees.deliveryRef(project.repoPath, baseBranch);
    } catch {
      if (await this.worktrees.hasCommitsSinceBase(wt.path, wt.baseCommit, from.head, from.tree)) {
        throw new Error(`母单 ${epicId} 的隔离工作树（${wt.branch}）存在未合入的代码提交，已拦截删除，请先合入或清理工作树`);
      }
      return;
    }
    const hasCommits = await this.worktrees.hasCommitsSinceBase(wt.path, wt.baseCommit, from.head, from.tree);
    if (!hasCommits) return;
    if (await this.worktrees.arePatchesAbsorbed(wt.path, target.head, from.head)) return;
    try {
      const preview = await this.worktrees.previewDelivery({ path: project.repoPath }, wt, target, from);
      if (preview.tree === target.tree) return;
    } catch {
      throw new Error(`母单 ${epicId} 的隔离工作树（${wt.branch}）存在未解决冲突或未合入的代码提交，已拦截删除，请先合入或清理工作树`);
    }
    throw new Error(`母单 ${epicId} 的隔离工作树（${wt.branch}）存在未合入的代码提交，已拦截删除，请先合入或清理工作树`);
  }

  private async assertEpicDeletable(
    project: ProjectRecord,
    epic: TicketEpicRecord,
    childTickets: TeamTicketRecord[],
  ): Promise<void> {
    const snapshot = this.store.getSnapshot();
    const childIds = new Set(childTickets.map(t => t.id));
    const autoRun =
      snapshot.epicAutoRuns?.find(r => r.projectId === project.id && r.epicId === epic.id) ??
      this.store.listEpicAutoRuns().find(r => r.projectId === project.id && r.epicId === epic.id);

    if (autoRun?.status === "running" || this.epicHooks.isEpicAutoRunning?.(project.id, epic.id)) {
      throw new Error(`母单 ${epic.id} 正在自动连跑中，请先停止连跑后再删除`);
    }

    if (
      snapshot.mergeTrains?.some(m => m.projectId === project.id && m.epicId === epic.id) ||
      this.epicHooks.isEpicLanding?.(project.id, epic.id)
    ) {
      throw new Error(`母单 ${epic.id} 正在合入列车中，请等待合入完成后再删除`);
    }

    const runningVerify = snapshot.ticketVerifications?.find(
      v => v.projectId === project.id && childIds.has(v.ticketId) && v.status === "running",
    );
    const busyVerifyTicketId =
      runningVerify?.ticketId ??
      childTickets.find(t => this.epicHooks.isTicketVerifyRunning?.(project.id, t.id))?.id;
    if (busyVerifyTicketId) {
      throw new Error(`母单 ${epic.id} 下子单 ${busyVerifyTicketId} 正在执行验收命令，请先取消验收后再删除`);
    }

    const wtIds = new Set<string>();
    if (autoRun?.worktreeId) wtIds.add(autoRun.worktreeId);
    for (const t of childTickets) {
      if (t.worktreeId) wtIds.add(t.worktreeId);
    }
    const epicWorktrees = snapshot.worktrees.filter(
      w => w.projectId === project.id && !w.isMainCheckout && w.status !== "archived" && wtIds.has(w.id),
    );

    for (const wt of epicWorktrees) {
      if (this.store.hasRunningTasks(wt.id)) {
        throw new Error(`母单 ${epic.id} 关联的隔离工作树（${wt.branch}）仍有正在进行的任务，请先停止后再删除`);
      }
      if (snapshot.mainPreviews?.some(p => p.projectId === project.id && p.sourceWorktreeId === wt.id)) {
        throw new Error(`母单 ${epic.id} 关联的隔离工作树（${wt.branch}）正用于主工程临时试玩，请先停止试玩后再删除`);
      }
    }

    if (!project.isGitRepo || !epicWorktrees.length) return;

    const hasEpicInSnapshot = snapshot.ticketEpics.some(e => e.projectId === project.id && e.id === epic.id);
    if (epicWorktrees.length === 1 && hasEpicInSnapshot && this.epicHooks.inspectEpicDelivery) {
      const state = await this.epicHooks.inspectEpicDelivery({ projectId: project.id, epicId: epic.id });
      const branchLabel = state.branch ?? epicWorktrees[0].branch;
      if (state.hasUncommittedChanges) {
        throw new Error(`母单 ${epic.id} 的隔离工作树（${branchLabel}）存在未提交的本地改动，已拦截删除，请先提交、合入或清理工作树`);
      }
      if (state.status === "landed" || state.status === "no_changes") {
        return;
      }
      if (state.status === "conflict") {
        throw new Error(`母单 ${epic.id} 的隔离工作树（${branchLabel}）存在未解决的合入冲突，已拦截删除，请先处理冲突后再删除`);
      }
      if (state.status === "ready" || state.status === "base_dirty") {
        throw new Error(`母单 ${epic.id} 的隔离工作树（${branchLabel}）存在未合入的代码改动，已拦截删除，请先合入或清理工作树`);
      }
      if (state.status === "blocked") {
        throw new Error(`母单 ${epic.id} 当前处于受保护状态（${state.reason || "存在未合入改动或进行中的操作"}），已拦截删除`);
      }
    }

    for (const wt of epicWorktrees) {
      await this.assertWorktreeNotUnlanded(project, epic.id, wt);
    }
  }

  deleteEpic(cmd: Command<"ticket.epic.delete">) {
    return this.serial(cmd.projectId, async project => {
      const data = await this.loadWithLocalAgents(project);
      const epic = data.epics.find(e => e.id === cmd.epicId);
      if (!epic) throw new Error(`找不到母单 ${cmd.epicId}`);
      const childTickets = data.tickets.filter(t => t.epicId === epic.id);

      await this.assertEpicDeletable(project, epic, childTickets);

      if (childTickets.length > 0 && cmd.cascade !== true) {
        throw new Error(`母单 ${epic.id} 下仍有 ${childTickets.length} 张子单，请先清理子单或确认级联删除`);
      }

      const deletedTicketIds = childTickets.map(t => t.id);
      const deletedSet = new Set(deletedTicketIds);
      const now = new Date().toISOString();
      const epics = data.epics.filter(e => e.id !== epic.id);
      const tickets = data.tickets
        .filter(t => t.epicId !== epic.id)
        .map(t =>
          t.dependsOn.some(dep => deletedSet.has(dep))
            ? { ...t, dependsOn: t.dependsOn.filter(dep => !deletedSet.has(dep)), updatedAt: now }
            : t,
        );

      await this.persist(project, data, { epics, tickets }, "ticket.epic.deleted", epic.id);
      this.store.db
        .prepare("DELETE FROM epic_auto_runs WHERE project_id = ? AND epic_id = ?")
        .run(project.id, epic.id);
      this.epicHooks.onEpicDeleted?.(project.id, epic.id);
      return { deletedEpicId: epic.id, deletedTicketIds };
    });
  }

  batchUpdateTickets(cmd: Command<"ticket.batch.update">) {
    const ticketIds = Array.isArray(cmd.ticketIds)
      ? [...new Set(cmd.ticketIds.map(id => (typeof id === "string" ? id.trim() : "")).filter(Boolean))]
      : [];
    if (!ticketIds.length) return Promise.reject(new Error("请至少选择一张要更新的单子"));

    let nextStatus: TeamTicketRecord["status"] | undefined;
    let nextPriority: TeamTicketRecord["priority"] | undefined;
    let nextKind: TeamTicketRecord["kind"] | undefined;
    let nextAssignee: string | undefined;
    let nextReviewer: string | undefined;
    let addTags: string[] = [];
    let removeTags: string[] = [];
    try {
      if (cmd.status !== undefined) {
        if (!["open", "in_progress", "in_review", "done"].includes(cmd.status)) {
          throw new Error("无效的单子状态");
        }
        nextStatus = cmd.status;
      }
      if (cmd.priority !== undefined) nextPriority = priority(cmd.priority);
      if (cmd.kind !== undefined) nextKind = ticketKind(cmd.kind);
      if (cmd.assignee !== undefined) nextAssignee = requiredPerson(cmd.assignee, "负责人");
      if (cmd.reviewer !== undefined) nextReviewer = requiredPerson(cmd.reviewer, "验收人");
      if (cmd.addTags !== undefined) addTags = ticketTags(cmd.addTags) ?? [];
      if (cmd.removeTags !== undefined) {
        if (!Array.isArray(cmd.removeTags)) throw new Error("标签格式无效");
        removeTags = [...new Set(cmd.removeTags.map(tag => required(tag, "标签")))];
      }
      if (
        nextStatus === undefined &&
        nextPriority === undefined &&
        nextKind === undefined &&
        nextAssignee === undefined &&
        nextReviewer === undefined &&
        addTags.length === 0 &&
        removeTags.length === 0
      ) {
        throw new Error("请至少指定一项要批量修改的字段");
      }
    } catch (err) {
      return Promise.reject(err);
    }

    return this.serial(cmd.projectId, async project => {
      const data = await this.loadWithLocalAgents(project);
      const requestedSet = new Set(ticketIds);
      const indexById = new Map(ticketIds.map((id, idx) => [id, idx]));
      const byId = new Map(data.tickets.map(t => [t.id, t]));

      // Process prerequisites before dependents when batch-marking done so valid chains succeed atomically.
      const orderedIds: string[] = [];
      if (nextStatus === "done") {
        const visited = new Set<string>();
        const visiting = new Set<string>();
        const visit = (id: string) => {
          if (visited.has(id) || visiting.has(id)) return;
          visiting.add(id);
          const item = byId.get(id);
          if (item) {
            for (const dep of item.dependsOn) {
              if (requestedSet.has(dep)) visit(dep);
            }
          }
          visiting.delete(id);
          visited.add(id);
          orderedIds.push(id);
        };
        for (const id of ticketIds) visit(id);
      } else {
        orderedIds.push(...ticketIds);
      }

      const removeTagSet = new Set(removeTags);
      const now = new Date().toISOString();
      let workingData = data;
      const updatedMap = new Map<string, TeamTicketRecord>();
      const skippedMap = new Map<string, { ticketId: string; reason: string }>();

      for (const ticketId of orderedIds) {
        try {
          const current = findTicket(workingData, ticketId);
          let nextTags = current.tags;
          if (removeTagSet.size || addTags.length) {
            const filtered = (current.tags ?? []).filter(tag => !removeTagSet.has(tag));
            const seen = new Set(filtered);
            for (const tag of addTags) {
              if (!seen.has(tag)) {
                seen.add(tag);
                filtered.push(tag);
              }
            }
            nextTags = filtered.length ? filtered : undefined;
          }

          const candidate = validateTicket({
            ...current,
            status: nextStatus ?? current.status,
            priority: nextPriority ?? current.priority,
            kind: nextKind ?? current.kind,
            assignee: nextAssignee ?? current.assignee,
            reviewer: nextReviewer ?? current.reviewer,
            tags: nextTags,
            updatedAt: now,
          });

          if (this.remote || current.linkedTempRef || nextAssignee !== undefined) {
            required(candidate.assignee, "负责人");
          }
          if (candidate.status !== "open" && candidate.status !== current.status) {
            assertDependenciesDone(workingData, candidate.dependsOn);
          }

          workingData = this.withTicket(workingData, candidate);
          updatedMap.set(ticketId, candidate);
        } catch (error) {
          skippedMap.set(ticketId, {
            ticketId,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }

      const updated = [...updatedMap.values()].sort(
        (a, b) => (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0),
      );
      const skipped = [...skippedMap.values()].sort(
        (a, b) => (indexById.get(a.ticketId) ?? 0) - (indexById.get(b.ticketId) ?? 0),
      );

      if (!updated.length) {
        return { updated, skipped };
      }

      await this.persist(
        project,
        data,
        workingData,
        "ticket.batch.updated",
        updated.length === 1 ? updated[0].id : project.id,
      );
      return { updated, skipped };
    });
  }

  batchDeleteTickets(cmd: Command<"ticket.batch.delete">) {
    const ticketIds = Array.isArray(cmd.ticketIds)
      ? [...new Set(cmd.ticketIds.map(id => (typeof id === "string" ? id.trim() : "")).filter(Boolean))]
      : [];
    if (!ticketIds.length) return Promise.reject(new Error("请至少选择一张要删除的单子"));

    return this.serial(cmd.projectId, async project => {
      const data = await this.loadWithLocalAgents(project);
      const snapshot = this.store.getSnapshot();
      const byId = new Map(data.tickets.map(t => [t.id, t]));
      const activeAutoTicketIds = new Set(
        [...(snapshot.epicAutoRuns ?? []), ...this.store.listEpicAutoRuns()]
          .filter(r => r.projectId === project.id && r.status === "running" && r.activeTicketId)
          .map(r => r.activeTicketId!),
      );
      const runningVerifyIds = new Set(
        (snapshot.ticketVerifications ?? [])
          .filter(v => v.projectId === project.id && v.status === "running")
          .map(v => v.ticketId),
      );

      const deletedIds: string[] = [];
      const skipped: Array<{ ticketId: string; reason: string }> = [];

      for (const ticketId of ticketIds) {
        const current = byId.get(ticketId);
        if (!current) {
          skipped.push({ ticketId, reason: `找不到单子 ${ticketId}` });
          continue;
        }
        if (activeAutoTicketIds.has(ticketId)) {
          skipped.push({ ticketId, reason: "该单子正在自动连跑执行中，请先停止连跑后再删除" });
          continue;
        }
        if (runningVerifyIds.has(ticketId) || this.epicHooks.isTicketVerifyRunning?.(project.id, ticketId)) {
          skipped.push({ ticketId, reason: "该单子正在执行验收命令，请先取消验收后再删除" });
          continue;
        }
        deletedIds.push(ticketId);
      }

      if (!deletedIds.length) {
        return { deletedIds, skipped, cleanedDependentIds: [] };
      }

      const deletedSet = new Set(deletedIds);
      const now = new Date().toISOString();
      const cleanedDependentIds: string[] = [];
      const tickets = data.tickets
        .filter(t => !deletedSet.has(t.id))
        .map(t => {
          if (!t.dependsOn.some(dep => deletedSet.has(dep))) return t;
          cleanedDependentIds.push(t.id);
          return {
            ...t,
            dependsOn: t.dependsOn.filter(dep => !deletedSet.has(dep)),
            updatedAt: now,
          };
        });

      await this.persist(
        project,
        data,
        { epics: data.epics, tickets },
        "ticket.batch.deleted",
        deletedIds.length === 1 ? deletedIds[0] : project.id,
      );
      return { deletedIds, skipped, cleanedDependentIds };
    });
  }

  deleteTicket(cmd: Command<"ticket.delete">) {
    return this.serial(cmd.projectId, async project => {
      const data = await this.loadWithLocalAgents(project);
      const { id } = findTicket(data, cmd.ticketId);
      const tickets = data.tickets.filter(t => t.id !== id).map(t => t.dependsOn.includes(id)
        ? { ...t, dependsOn: t.dependsOn.filter(dep => dep !== id), updatedAt: new Date().toISOString() } : t);
      await this.persist(project, data, { epics: data.epics, tickets }, "ticket.deleted", id);
      return { deletedId: id };
    });
  }

  resolveTicketForGit(projectId: string, ticketId: string, preferredWorktreeId?: string) {
    return this.serial(projectId, async project => {
      if (!project.isGitRepo) throw new Error("普通文件夹项目不支持 Git 上传");
      const data = await this.loadWithLocalAgents(project);
      const ticket = findTicket(data, ticketId);
      if (ticket.status !== "done") {
        throw new Error(`仅已验收结单（done）的单子可发起 Git 上传，当前状态为 ${ticket.status}`);
      }
      const activeWorktrees = this.store
        .listWorktreesForProject(project.id)
        .filter(w => w.status !== "archived");

      let worktree: WorktreeRecord | undefined;
      if (ticket.worktreeId) {
        if (preferredWorktreeId && preferredWorktreeId !== ticket.worktreeId) {
          throw new Error("指定工作区与单子绑定的工作区不一致");
        }
        worktree = activeWorktrees.find(w => w.id === ticket.worktreeId);
        if (!worktree || !existsSync(worktree.path)) {
          throw new Error("找不到单子绑定的工作区，请检查工作区是否已删除或归档");
        }
      } else if (preferredWorktreeId) {
        worktree = activeWorktrees.find(w => w.id === preferredWorktreeId);
        if (!worktree || !existsSync(worktree.path)) {
          throw new Error("找不到指定的工作区");
        }
      } else if (ticket.branch) {
        worktree = activeWorktrees.find(w => w.branch === ticket.branch && existsSync(w.path));
        if (!worktree) {
          throw new Error(`找不到与单子分支 ${ticket.branch} 匹配的活动工作区`);
        }
      } else {
        worktree = activeWorktrees.find(w => w.isMainCheckout && existsSync(w.path));
        if (!worktree) {
          throw new Error("找不到当前项目的可用工作区");
        }
      }

      if (ticket.branch && worktree.branch !== ticket.branch) {
        throw new Error(`单子绑定分支（${ticket.branch}）与工作区当前分支（${worktree.branch}）不一致，请先核对分支`);
      }

      return { project, ticket, worktree };
    });
  }

  recordGitDelivery(projectId: string, ticketId: string, delivery: TicketGitDeliveryRecord) {
    return this.serial(projectId, async project => {
      const apply = (data: TicketData): { ticket: TeamTicketRecord; next: TicketData } => {
        const current = findTicket(data, ticketId);
        const ticket = validateTicket({
          ...current,
          gitDelivery: delivery,
          updatedAt: new Date().toISOString(),
        });
        return { ticket, next: this.withTicket(data, ticket) };
      };

      const data = await this.loadWithLocalAgents(project);
      const { ticket, next } = apply(data);
      try {
        await this.persist(project, data, next, "ticket.git.pushed", ticket.id);
        return ticket;
      } catch (err) {
        if (this.remote && this.isConflictError(err)) {
          const fresh = await this.loadRemoteFreshWithLocalAgents(project);
          const retried = apply(fresh);
          await this.persist(project, fresh, retried.next, "ticket.git.pushed", retried.ticket.id);
          return retried.ticket;
        }
        if (this.remote) {
          // Push already succeeded on the Git remote; retain receipt locally and flush once Hub recovers.
          this.store.replaceTickets(project.id, next.epics, next.tickets, "ticket.git.pushed", ticket.id);
          this.dirtyRemoteProjects.add(project.id);
          return ticket;
        }
        throw err;
      }
    });
  }
}
