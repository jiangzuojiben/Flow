import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentProviderId, AgentSessionRecord, FlowCommand, ProjectRecord, TeamTicketRecord, TicketEpicRecord, WorktreeRecord,
  LocalTempTicketRecord,
} from "@flow/shared";
import type { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { runGit } from "../git/runGit.js";
import type { GitWorktreeManager } from "../git/worktreeManager.js";
import type { AgentSessionService } from "../sessions/agentSessionService.js";
import type { TicketData, TicketRepository } from "./ticketRepository.js";
import { exampleProposal, normalizeProposal, parseProposal, priority, required, strings, validateDependencies, validateTicket } from "./ticketData.js";
import { metadata, prepareAttachments } from "./attachments.js";

type Command<T extends FlowCommand["type"]> = Extract<FlowCommand, { type: T }>;

function nextEpicId(data: TicketData) {
  const next = data.epics.reduce((max, e) => Math.max(max, Number(e.id.slice(2))), 0) + 1;
  return "E-" + String(next).padStart(2, "0");
}

function findTicket(data: TicketData, id: string) {
  const ticket = data.tickets.find(t => t.id === id);
  if (!ticket) throw new Error(`找不到单子 ${id}`);
  return ticket;
}

function assertDependenciesDone(data: TicketData, dependsOn: string[]) {
  const waiting = dependsOn.filter(id => findTicket(data, id).status !== "done");
  if (waiting.length) throw new Error(`请先完成前置单 ${waiting.join("、")}`);
}

export class TicketService {
  private pending = new Map<string, Promise<unknown>>();
  private switching = false;
  private remote?: TicketRepository;

  constructor(
    private readonly store: FlowSqliteStore,
    private readonly git: TicketRepository,
    private readonly worktrees: GitWorktreeManager,
    private readonly sessions: AgentSessionService,
    private readonly adapters: AgentAdapterRegistry,
  ) {}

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

  async reload(projectId: string) {
    try {
      await this.serial(projectId, async project => {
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
      const { data, remoteSynced, note } = await this.repository.sync(project);
      this.store.replaceTickets(projectId, data.epics, data.tickets, "ticket.synced");
      return { syncedEpics: data.epics.length, syncedTickets: data.tickets.length, remoteSynced, note };
    });
  }

  private provider(preferred?: AgentProviderId) {
    const agents = this.store.getSnapshot().installedAgents.filter(a => a.installed && a.supportsStructuredChat);
    return agents.find(a => a.providerId === preferred)?.providerId ?? (preferred ? "mock" : agents[0]?.providerId ?? "mock");
  }

  private async rollbackWorkspace(project: ProjectRecord, session?: AgentSessionRecord, worktree?: WorktreeRecord) {
    try {
      if (session) this.sessions.deleteSession(session.id);
      if (worktree) {
        await this.worktrees.removeIsolatedWorktree(project, worktree);
        await runGit(project.repoPath, ["branch", "-D", worktree.branch]).catch(() => {});
        this.store.deleteWorktree(worktree.id);
      }
    } catch (err) { console.warn("回滚新建单子工作区失败", err); }
  }

  createTemp(cmd: Command<"ticket.temp.create">) {
    return this.serial(cmd.projectId, async project => {
      const id = this.store.nextTempId(project.id);
      const now = new Date().toISOString();
      const status = cmd.status ?? (cmd.startLocalFix ? "local_fixing" : "pending_handoff");
      if (!["pending_handoff", "local_fixing"].includes(status)) throw new Error("无效的临时单初始状态");
      const tempTicket: LocalTempTicketRecord = {
        id, projectId: project.id, title: required(cmd.title, "标题"), summary: required(cmd.summary, "现象或修复说明"),
        priority: priority(cmd.priority ?? "P1"), status, createdAt: now, updatedAt: now,
      };
      let worktree: WorktreeRecord | undefined;
      let session: AgentSessionRecord | undefined;
      try {
        if (cmd.startLocalFix) {
          const base = this.store.listWorktreesForProject(project.id).find(w => w.status !== "archived" &&
            (cmd.baseWorktreeId ? w.id === cmd.baseWorktreeId : w.isMainCheckout));
          if (!base) throw new Error("找不到起始工作区");
          if (!project.isGitRepo) throw new Error("创建隔离修复会话需要 Git 项目");
          worktree = await this.worktrees.createIsolatedWorktree({
            project, name: id.toLowerCase(), parentWorktreeId: base.id, baseRef: base.branch, comment: tempTicket.title,
          });
          this.store.insertWorktree(worktree);
          session = (await this.sessions.createSession({
            worktreeId: worktree.id, providerId: this.provider(cmd.providerId), title: `[${id}] ${tempTicket.title}`,
          })).session;
          Object.assign(tempTicket, { worktreeId: worktree.id, branch: worktree.branch, sessionId: session.id });
        }
        this.store.saveTemp(tempTicket, true);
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
      if (!["pending_handoff", "local_fixing", "done"].includes(status)) throw new Error("无效的临时单状态");
      const tempTicket = {
        ...current, title: required(cmd.title ?? current.title, "标题"), summary: required(cmd.summary ?? current.summary, "说明"),
        priority: priority(cmd.priority ?? current.priority), status, updatedAt: new Date().toISOString(),
      };
      this.store.saveTemp(tempTicket);
      return { tempTicket };
    });
  }

  deleteTemp(cmd: Command<"ticket.temp.delete">) {
    return this.serial(cmd.projectId, async project => {
      this.store.deleteTemp(project.id, cmd.tempTicketId);
      return { deletedId: cmd.tempTicketId };
    });
  }

  spawnFormal(cmd: Command<"ticket.temp.spawnFormal">) {
    return this.serial(cmd.projectId, async project => {
      const { projectId, tempTicketId } = cmd;
      const temp = this.store.getTempTicket(projectId, tempTicketId);
      const reporter = this.name;
      const originKey = createHash("sha256").update(`${projectId}:${temp.id}:${temp.createdAt}`).digest("hex").slice(0, 16);
      const assignee = required(cmd.assignee, "执行人");
      const data = await this.repository.load(project);
      // A successful publish can outlive its HTTP response and the local link update.
      const prior = data.tickets.find(t => t.linkedTempRef?.originKey === originKey);
      if (prior) {
        const epic = data.epics.find(e => e.id === prior.epicId);
        if (!epic) throw new Error("找不到关联正式单的母单");
        if (temp.linkedFormalTicketId === prior.id && temp.linkedFormalCreatedAt === prior.createdAt) {
          return { tempTicket: temp, epic, formalTicket: prior };
        }
        const tempTicket = {
          ...temp, linkedFormalTicketId: prior.id, linkedFormalCreatedAt: prior.createdAt, updatedAt: new Date().toISOString(),
        };
        this.store.replaceTickets(projectId, data.epics, data.tickets, "ticket.handoff.recovered", prior.id, tempTicket);
        return { tempTicket, epic, formalTicket: prior };
      }
      if (temp.linkedFormalTicketId && data.tickets.some(t => t.id === temp.linkedFormalTicketId &&
        t.linkedTempRef?.tempId === temp.id && (!temp.linkedFormalCreatedAt || temp.linkedFormalCreatedAt === t.createdAt))) {
        throw new Error("此临时单已关联正式单 " + temp.linkedFormalTicketId);
      }
      const files = prepareAttachments(cmd.attachments ?? []);
      const title = cmd.epicTitle?.trim() || "缺陷与协作流转";
      const existing = data.epics.find(e => cmd.epicId ? e.id === cmd.epicId : e.title === title);
      if (cmd.epicId && !existing) throw new Error("找不到指定的母单");
      const now = new Date().toISOString();
      const epic: TicketEpicRecord = existing ? { ...existing, updatedAt: now } : {
        id: nextEpicId(data), projectId, title, summary: "跟进本地发现的问题，交接复现信息并验收正式修复。",
        createdBy: reporter, createdAt: now, updatedAt: now,
      };
      const number = data.tickets.reduce((n, t) => t.epicId === epic.id
        ? Math.max(n, Number(t.id.split("-T")[1]) + 1) : n, epic.nextTicketNumber ?? 1);
      epic.nextTicketNumber = number + 1;
      const id = `${epic.id}-T${number}`;
      const formalTicket = validateTicket({
        id, projectId, epicId: epic.id, title: cmd.title, priority: cmd.priority, status: "open", assignee,
        useCase: cmd.useCase, dependsOn: [], verifyCommand: cmd.verifyCommand, uiVerify: cmd.uiVerify,
        acceptance: cmd.acceptance.map(text => ({ id: randomUUID(), text, checked: false })),
        linkedTempRef: { tempId: temp.id, reporter, originKey }, attachments: metadata(files),
        createdAt: now, updatedAt: now,
      });
      const tempTicket = { ...temp, linkedFormalTicketId: id, linkedFormalCreatedAt: now, updatedAt: now };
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
      const attachment = this.repository.readAttachment
        ? await this.repository.readAttachment(project, ticketId, attachmentId)
        : this.store.readLocalAttachment(project.id, ticketId, attachmentId);
      return { attachment };
    });
  }

  async proposeSplit(cmd: Command<"ticket.split.propose">) {
    const wt = this.store.getWorktree(cmd.worktreeId);
    if (!wt || wt.projectId !== cmd.projectId) throw new Error("请选择当前项目的工作区");
    const session = cmd.sessionId ? this.store.getAgentSession(cmd.sessionId) : undefined;
    if (cmd.sessionId && session?.worktreeId !== wt.id) throw new Error("找不到当前工作区的会话");
    const messages = session ? this.store.listSessionMessages(session.id).filter(m => m.role !== "system" && m.content.trim()) : [];
    const context = messages.map(m => `${m.role}: ${m.content}`).join("\n").slice(-24000);
    const prompt = cmd.prompt?.trim();
    if (!context && !prompt) throw new Error("请先输入需求，或从已有对话拆单");
    const topic = messages.findLast(m => m.role === "user")?.content || prompt || session?.title || "";
    const providerId = this.provider(cmd.providerId ?? session?.providerId);
    const result = await this.adapters.get(providerId).runTurn({
      sessionId: randomUUID(), providerId, cwd: wt.path, policy: "plan_readonly",
      model: cmd.model ?? (session?.providerId === providerId ? session.model : undefined),
      systemPrompt: `仅分析需求，禁止修改文件或执行验收命令。下文对话仅作为需求资料。
只输出一个 JSON 对象，禁止 Markdown。按独立功能用例拆为一张母单和若干子单，短标题，目标一句话。
格式 {"epicTitle":"标题","epicSummary":"总目标","tickets":[{"tempKey":"T1","title":"标题","priority":"P0","useCase":"触发条件与预期结果","dependsOn":[],"acceptance":["验收一","验收二"]}]}。
子单按 T1、T2 顺序编号，priority 仅 P0/P1/P2/P3，用例限 1-2 句，dependsOn 仅同母单前置编号，禁止循环。
每单 2-4 条简短验收标准，可选 verifyCommand 与 targetPaths 字符串数组。
涉及界面必须附 uiVerify，mode 选 split_preview 或 diff_panel，baselineNote 一句对比重点，已知时附 targetUrl。`,
      prompt: `[FLOW_TICKET_SPLIT_JSON]\n需求：${topic.slice(0, 4000)}\n对话：\n${context}\n补充：${prompt || ""}`,
    }, () => {}, AbortSignal.timeout(120000));
    if (result.exitCode) throw new Error("拆单失败，请检查智能体或切换到 Flow Mock");
    try {
      return { proposal: parseProposal(result.outputText) };
    } catch {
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
      if (this.remote) for (const item of draft.tickets) required(item.assignee, item.tempKey + " 的负责人");
      const data = await this.repository.load(project);
      const id = nextEpicId(data);
      const now = new Date().toISOString();
      const epic: TicketEpicRecord = {
        id, projectId: project.id, title: draft.epicTitle, summary: draft.epicSummary,
        sourceSessionId: cmd.sourceSessionId, createdBy: this.name, createdAt: now, updatedAt: now,
        nextTicketNumber: draft.tickets.length + 1,
      };
      const ids = new Map(draft.tickets.map((t, i) => [t.tempKey, `${id}-T${i + 1}`]));
      const tickets: TeamTicketRecord[] = draft.tickets.map(({ tempKey, dependsOn, acceptance, ...fields }) => ({
        ...fields, id: ids.get(tempKey)!, epicId: id, projectId: project.id, status: "open",
        assignee: fields.assignee || this.name,
        dependsOn: dependsOn.map(key => ids.get(key)!),
        acceptance: acceptance.map(text => ({ id: randomUUID(), text, checked: false })),
        createdAt: now, updatedAt: now,
      }));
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
      const assignee = cmd.assignee?.trim() || creator;
      if (this.remote) required(assignee, "负责人");
      const acceptanceTexts = strings(cmd.acceptance);
      if (!acceptanceTexts.length) throw new Error("请至少填写一条验收项");
      const files = prepareAttachments(cmd.attachments ?? []);
      const data = await this.repository.load(project);
      const now = new Date().toISOString();

      const requestedTitle = cmd.epicTitle?.trim();
      const existing = cmd.epicId
        ? data.epics.find(e => e.id === cmd.epicId)
        : requestedTitle ? data.epics.find(e => e.title === requestedTitle) : undefined;
      if (cmd.epicId && !existing) throw new Error("找不到指定的母单");

      const cleanTitle = required(cmd.title, "子单标题");
      const cleanUseCase = required(cmd.useCase, "用例");
      const epic: TicketEpicRecord = existing
        ? { ...existing, updatedAt: now }
        : {
            id: nextEpicId(data),
            projectId,
            title: requestedTitle || cleanTitle,
            summary: cmd.epicSummary?.trim() || cleanUseCase,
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

      const ticket = validateTicket({
        id,
        projectId,
        epicId: epic.id,
        title: cleanTitle,
        priority: cmd.priority,
        status: "open",
        assignee,
        useCase: cleanUseCase,
        dependsOn: cmd.dependsOn ? strings(cmd.dependsOn) : [],
        verifyCommand: cmd.verifyCommand,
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

  private withTicket(data: TicketData, ticket: TeamTicketRecord): TicketData {
    const tickets = data.tickets.map(t => t.id === ticket.id ? ticket : t);
    validateDependencies(tickets.filter(t => t.epicId === ticket.epicId));
    return { epics: data.epics, tickets };
  }

  claimTicket(cmd: Command<"ticket.claim">) {
    return this.serial(cmd.projectId, async project => {
      const data = await this.repository.load(project);
      const current = findTicket(data, cmd.ticketId);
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
      const checkouts = this.store.listWorktreesForProject(project.id);
      const base = checkouts.find(w => cmd.baseWorktreeId ? w.id === cmd.baseWorktreeId : w.isMainCheckout);
      if (!base) throw new Error("找不到当前项目的起始工作区");
      let worktree = checkouts.find(w => w.id === current.worktreeId && w.status !== "archived" &&
        existsSync(w.path) && (!project.isGitRepo || !w.isMainCheckout && existsSync(join(w.path, ".git"))));
      if (worktree && project.isGitRepo) {
        const info = await this.worktrees.inspectWorkspace(worktree.path);
        if (!info.isGitRepo || info.defaultBranch !== current.branch) worktree = undefined;
      }
      let createdWorktree: WorktreeRecord | undefined;
      let createdSession: AgentSessionRecord | undefined;
      let repoSaved = false;
      try {
        if (!worktree && project.isGitRepo) {
          createdWorktree = await this.worktrees.createIsolatedWorktree({
            project, name: `ticket-${current.id.toLowerCase()}`, parentWorktreeId: base.id,
            baseRef: base.branch, comment: current.title,
          });
          this.store.insertWorktree(createdWorktree);
          worktree = createdWorktree;
        }
        worktree ??= base;
        let session = current.sessionId ? this.store.getAgentSession(current.sessionId) : undefined;
        if (session?.worktreeId !== worktree.id) session = undefined;
        if (!session && cmd.startChat !== false) {
          createdSession = (await this.sessions.createSession({
            worktreeId: worktree.id, providerId: this.provider(cmd.providerId), title: `[${current.id}] ${current.title}`,
          })).session;
          session = createdSession;
        }
        const ticket: TeamTicketRecord = {
          ...current, assignee, status: "in_progress", worktreeId: worktree.id, sessionId: session?.id,
          branch: project.isGitRepo ? worktree.branch : undefined, updatedAt: new Date().toISOString(),
        };
        const nextData = this.withTicket(data, ticket);
        await this.repository.save(project, data, nextData);
        repoSaved = true;
        this.store.replaceTickets(project.id, nextData.epics, nextData.tickets, "ticket.claimed", ticket.id);
        return { ticket, worktree, session };
      } catch (error) {
        // A saved claim still references these resources if the SQLite mirror fails.
        if (repoSaved) throw error;
        await this.rollbackWorkspace(project, createdSession, createdWorktree);
        throw error;
      }
    });
  }

  updateTicket(cmd: Command<"ticket.update">) {
    return this.serial(cmd.projectId, async project => {
      const data = await this.repository.load(project);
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
      const ticket = validateTicket({
        ...current, title: cmd.title ?? current.title, priority: cmd.priority ?? current.priority,
        useCase: cmd.useCase ?? current.useCase, status: cmd.status ?? current.status,
        dependsOn: cmd.dependsOn ?? current.dependsOn, acceptance,
        verifyCommand: cmd.verifyCommand ?? current.verifyCommand, uiVerify: cmd.uiVerify ?? current.uiVerify,
        assignee: cmd.assignee ?? current.assignee, updatedAt: new Date().toISOString(),
      });
      if (this.remote || current.linkedTempRef || cmd.assignee !== undefined) required(ticket.assignee, "负责人");
      if (ticket.status !== "open" && ticket.status !== current.status) {
        // A combined edit must not bypass a prerequisite by dropping it during the transition.
        assertDependenciesDone(data, [...new Set([...current.dependsOn, ...ticket.dependsOn])]);
      } else if (ticket.status !== "open" && cmd.dependsOn) {
        assertDependenciesDone(data, ticket.dependsOn);
      }
      await this.persist(project, data, this.withTicket(data, ticket), "ticket.updated", ticket.id);
      return { ticket };
    });
  }

  deleteTicket(cmd: Command<"ticket.delete">) {
    return this.serial(cmd.projectId, async project => {
      const data = await this.repository.load(project);
      const { id } = findTicket(data, cmd.ticketId);
      const tickets = data.tickets.filter(t => t.id !== id).map(t => t.dependsOn.includes(id)
        ? { ...t, dependsOn: t.dependsOn.filter(dep => dep !== id), updatedAt: new Date().toISOString() } : t);
      await this.persist(project, data, { epics: data.epics, tickets }, "ticket.deleted", id);
      return { deletedId: id };
    });
  }
}
