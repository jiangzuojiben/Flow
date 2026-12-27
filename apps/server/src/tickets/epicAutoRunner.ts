import { existsSync } from "node:fs";
import { join } from "node:path";
import { agentPolicy, canLaunch, chooseAgent } from "@flow/shared";
import type {
  AgentPermission,
  AgentProviderId,
  AgentSessionRecord,
  EpicAutoRunRecord,
  ProjectRecord,
  TeamTicketRecord,
  TicketEpicRecord,
  WorktreeRecord,
} from "@flow/shared";
import type { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import type { GitWorktreeManager } from "../git/worktreeManager.js";
import { resolveIsolatedAutoPolicy, type AgentSessionService } from "../sessions/agentSessionService.js";
import { runCommand } from "../workflow/runCommand.js";
import type { TicketService } from "./ticketService.js";

function epicKey(projectId: string, epicId: string): string {
  return `${projectId}:${epicId}`;
}

const ANSI_PATTERN = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g;
const CONTROL_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const DIVIDER_LINE_PATTERN = /^[\u23af\u2500\u2501\-=_*\s[\]0-9/]+$/;
const FAILURE_LINE_PATTERN = /(?:^FAIL\b|AssertionError|TypeError|ReferenceError|SyntaxError|\berror TS\d+|\bError:|\bERR_)/;

export function summarizeVerifyFailure(stderr: string, stdout: string, maxChars = 240): string {
  const clean = (text: string) =>
    text
      .replace(/\r\n?/g, "\n")
      .replace(ANSI_PATTERN, "")
      .replace(CONTROL_PATTERN, "");
  const raw = clean(stderr).trim() || clean(stdout).trim();
  if (!raw) return "";
  const lines = raw
    .split("\n")
    .map(line => line.replace(/\s+/g, " ").trim())
    .filter(line => line.length > 0 && !DIVIDER_LINE_PATTERN.test(line));
  if (!lines.length) return "";
  const hitIndex = lines.findIndex(line => FAILURE_LINE_PATTERN.test(line));
  const picked = hitIndex >= 0 ? lines.slice(hitIndex, hitIndex + 3) : lines.slice(-3);
  const joined = picked.join(" | ");
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined;
}

const MAX_ATTACHMENT_TEXT_CHARS = 12_000;

export class EpicAutoRunner {
  private readonly records = new Map<string, EpicAutoRunRecord>();
  private readonly runningTasks = new Map<
    string,
    { controller: AbortController; promise: Promise<void> }
  >();
  private closing = false;

  constructor(
    private readonly store: FlowSqliteStore,
    private readonly tickets: TicketService,
    private readonly worktrees: GitWorktreeManager,
    private readonly sessions: AgentSessionService,
    private readonly adapters: AgentAdapterRegistry,
    private readonly events: {
      onStateChanged: () => void;
      onWorktreeChanged?: (worktreeId: string) => void;
    }
  ) {
    this.reloadFromStore();
  }

  reloadFromStore(): void {
    const persisted = this.store.listEpicAutoRuns();
    for (const key of [...this.records.keys()]) {
      if (!this.runningTasks.has(key)) {
        this.records.delete(key);
      }
    }
    for (const record of persisted) {
      const key = epicKey(record.projectId, record.epicId);
      if (!this.runningTasks.has(key)) {
        this.records.set(key, record);
      }
    }
  }

  private persistRecord(record: EpicAutoRunRecord): void {
    const key = epicKey(record.projectId, record.epicId);
    this.records.set(key, record);
    try {
      this.store.upsertEpicAutoRun(record);
    } catch {
      // Ignore if parent project was concurrently removed
    }
  }

  list(): EpicAutoRunRecord[] {
    return Array.from(this.records.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    );
  }

  isWorktreeBusy(worktreeId: string): boolean {
    for (const [key, record] of this.records.entries()) {
      if (
        record.worktreeId === worktreeId &&
        (record.status === "running" || this.runningTasks.has(key))
      ) {
        return true;
      }
    }
    return false;
  }

  isMine(ticket: TeamTicketRecord): boolean {
    const raw = ticket.assignee?.trim();
    if (!raw) return true;
    const self = this.store.teamHub.self;
    const currentMemberName = this.tickets.currentMemberName;
    const candidates = [
      self?.name,
      self?.handle,
      self?.handle ? `@${self.handle}` : "",
      self?.id,
      currentMemberName,
    ]
      .map(v => v?.trim())
      .filter((v): v is string => Boolean(v));
    return candidates.includes(raw);
  }

  start(params: {
    projectId: string;
    epicId: string;
    baseWorktreeId?: string;
    ifHasMineOnly?: boolean;
  }): EpicAutoRunRecord | undefined {
    if (this.closing) return undefined;
    const key = epicKey(params.projectId, params.epicId);
    const active = this.runningTasks.get(key);
    if (active && !active.controller.signal.aborted) {
      const existing = this.records.get(key);
      return existing ? { ...existing } : undefined;
    }

    const snap = this.store.getSnapshot();
    const project = snap.projects.find(p => p.id === params.projectId);
    if (!project) {
      if (params.ifHasMineOnly) return undefined;
      throw new Error("找不到项目");
    }
    const epic = snap.ticketEpics.find(
      e => e.projectId === params.projectId && e.id === params.epicId
    );
    if (!epic) {
      if (params.ifHasMineOnly) return undefined;
      throw new Error(`找不到母单 ${params.epicId}`);
    }
    const siblings = snap.teamTickets.filter(
      t => t.projectId === params.projectId && t.epicId === params.epicId
    );
    const hasPendingMine = siblings.some(
      t => this.isMine(t) && (t.status === "open" || t.status === "in_progress")
    );
    if (!hasPendingMine) {
      if (params.ifHasMineOnly) return undefined;
      throw new Error("当前母单没有待执行的本人子单");
    }

    const priorPromise = active?.promise;
    const prev = this.records.get(key);
    const controller = new AbortController();
    const now = new Date().toISOString();
    const record: EpicAutoRunRecord = {
      epicId: params.epicId,
      projectId: params.projectId,
      worktreeId: prev?.worktreeId,
      branch: prev?.branch,
      status: "running",
      activeTicketId: undefined,
      activeSessionId: undefined,
      completedTicketIds: prev?.completedTicketIds ? [...prev.completedTicketIds] : [],
      lastError: undefined,
      updatedAt: now,
    };
    this.persistRecord(record);

    const promise = (async () => {
      if (priorPromise) {
        await priorPromise.catch(() => {});
      }
      await this.runLoop(
        key,
        controller,
        params.projectId,
        params.epicId,
        params.baseWorktreeId
      );
    })().finally(() => {
      if (this.runningTasks.get(key)?.controller === controller) {
        this.runningTasks.delete(key);
      }
    });

    this.runningTasks.set(key, { controller, promise });
    this.events.onStateChanged();
    return { ...record };
  }

  stop(projectId: string, epicId: string): EpicAutoRunRecord | undefined {
    const key = epicKey(projectId, epicId);
    const active = this.runningTasks.get(key);
    const record = this.records.get(key);
    if (active && !active.controller.signal.aborted) {
      active.controller.abort(new Error("连跑已暂停"));
    }
    if (record?.activeSessionId) {
      this.sessions.abortTurn(record.activeSessionId);
    }
    if (!record) return undefined;
    const updated: EpicAutoRunRecord = {
      ...record,
      status: "paused",
      lastError: undefined,
      updatedAt: new Date().toISOString(),
    };
    this.persistRecord(updated);
    this.events.onStateChanged();
    return { ...updated };
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const [key, active] of this.runningTasks.entries()) {
      active.controller.abort(new Error("服务正在关闭"));
      const rec = this.records.get(key);
      if (rec?.activeSessionId) {
        this.sessions.abortTurn(rec.activeSessionId);
      }
    }
    await Promise.allSettled(Array.from(this.runningTasks.values(), item => item.promise));
    this.runningTasks.clear();
  }

  private patchRun(
    key: string,
    controller: AbortController,
    patch: Partial<Omit<EpicAutoRunRecord, "epicId" | "projectId">>
  ): EpicAutoRunRecord | undefined {
    if (this.runningTasks.get(key)?.controller !== controller) {
      return this.records.get(key);
    }
    const current = this.records.get(key);
    if (!current) return undefined;
    const next: EpicAutoRunRecord = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    if ("activeTicketId" in patch && patch.activeTicketId === undefined) {
      delete next.activeTicketId;
    }
    if ("activeSessionId" in patch && patch.activeSessionId === undefined) {
      delete next.activeSessionId;
    }
    if ("lastError" in patch && patch.lastError === undefined) {
      delete next.lastError;
    }
    this.persistRecord(next);
    if (!this.closing) {
      this.events.onStateChanged();
    }
    return next;
  }

  private interruptedError(): string | undefined {
    return this.closing ? "服务重启，连跑已中断，请点击继续连跑" : undefined;
  }

  private resolveReusableIsolatedWorktree(
    project: ProjectRecord,
    siblings: TeamTicketRecord[],
    preferredWorktreeId?: string
  ): WorktreeRecord | undefined {
    const checkouts = this.store.listWorktreesForProject(project.id);
    const isReusable = (wtId?: string): WorktreeRecord | undefined => {
      if (!wtId) return undefined;
      return checkouts.find(
        w =>
          w.id === wtId &&
          !w.isMainCheckout &&
          w.status !== "archived" &&
          existsSync(w.path) &&
          (!project.isGitRepo || existsSync(join(w.path, ".git")))
      );
    };

    const fromRun = isReusable(preferredWorktreeId);
    if (fromRun) return fromRun;

    for (const sibling of siblings) {
      const matched = isReusable(sibling.worktreeId);
      if (matched) return matched;
    }
    return undefined;
  }

  private async prepareEpicWorktree(
    project: ProjectRecord,
    epic: TicketEpicRecord,
    siblings: TeamTicketRecord[],
    currentWorktreeId?: string,
    baseWorktreeId?: string
  ): Promise<WorktreeRecord> {
    const reusable = this.resolveReusableIsolatedWorktree(project, siblings, currentWorktreeId);
    if (reusable) return reusable;

    const checkouts = this.store.listWorktreesForProject(project.id);
    const base =
      (baseWorktreeId
        ? checkouts.find(w => w.id === baseWorktreeId && w.status !== "archived" && existsSync(w.path))
        : undefined) ??
      checkouts.find(w => w.isMainCheckout && w.status !== "archived" && existsSync(w.path)) ??
      checkouts.find(w => w.status !== "archived" && existsSync(w.path));
    if (!base) {
      throw new Error("找不到当前项目的起始工作区");
    }

    if (!project.isGitRepo) {
      return base;
    }

    const epicWt = await this.worktrees.createIsolatedWorktree({
      project,
      name: `epic-${epic.id.toLowerCase()}`,
      parentWorktreeId: base.id,
      baseRef: base.branch,
      comment: `${epic.id} · ${epic.title}`,
    });
    this.store.insertWorktree(epicWt);
    return epicWt;
  }

  private resolveTicketAgent(ticket: TeamTicketRecord): {
    providerId: AgentProviderId;
    model?: string;
    effort?: string;
    fast?: boolean;
    botId?: string;
    policy: AgentPermission;
    defaultPolicy: AgentPermission;
  } {
    const spec = ticket.agentSpec;
    const bot = spec?.botId ? this.store.getRoleBot(spec.botId) : undefined;
    const settings = this.adapters.settings.settings;
    const available = this.adapters.settings.agents.filter(a => canLaunch(a, "chat"));
    const targetProvider = spec?.providerId ?? bot?.providerId;

    let providerId: AgentProviderId;
    let providerMatched: boolean;
    if (targetProvider && available.some(a => a.providerId === targetProvider)) {
      providerId = targetProvider;
      providerMatched = true;
    } else {
      providerId =
        chooseAgent(available, settings.preferred, "chat")?.providerId ??
        available.find(a => a.providerId !== "mock")?.providerId ??
        available[0]?.providerId ??
        "mock";
      providerMatched = !targetProvider;
    }

    const policy = resolveIsolatedAutoPolicy(settings, providerId);
    const defaultPolicy = agentPolicy(settings, providerId, "chat");
    const model = providerMatched
      ? (spec?.model ?? (bot?.providerId === providerId ? bot.model : undefined))
      : undefined;
    const effort = providerMatched ? spec?.effort : undefined;
    const fast = providerId === "codex" && providerMatched ? spec?.fast : undefined;
    const botId = bot && bot.providerId === providerId ? bot.id : undefined;

    return {
      providerId,
      model,
      effort,
      fast,
      botId,
      policy,
      defaultPolicy,
    };
  }

  private async readTextAttachments(
    projectId: string,
    ticket: TeamTicketRecord
  ): Promise<string> {
    const textFiles = ticket.attachments?.filter(a => a.kind === "text") ?? [];
    if (!textFiles.length) return "";

    const sections: string[] = [];
    let budget = MAX_ATTACHMENT_TEXT_CHARS;
    for (const file of textFiles) {
      if (budget <= 0) break;
      try {
        const { attachment } = await this.tickets.readAttachment({
          type: "ticket.attachment.read",
          projectId,
          ticketId: ticket.id,
          attachmentId: file.id,
        });
        const body = attachment.text?.trim();
        if (!body) continue;
        const clipped = body.length > budget ? `${body.slice(0, budget)}\n…[附件已截断]` : body;
        budget -= clipped.length;
        sections.push(`[附件 · ${file.name}]\n${clipped}`);
      } catch {
        // Ignore attachments unavailable on local checkout
      }
    }
    return sections.length ? `\n\n${sections.join("\n\n")}` : "";
  }

  private async buildTicketPrompt(params: {
    project: ProjectRecord;
    epic: TicketEpicRecord;
    ticket: TeamTicketRecord;
    epicWt: WorktreeRecord;
  }): Promise<string> {
    const { project, epic, ticket, epicWt } = params;
    const attachmentBlock = await this.readTextAttachments(project.id, ticket);
    const lines: string[] = [
      `[${ticket.id} · ${ticket.priority}] ${ticket.title}`,
      `所属母单：${epic.id} · ${epic.title}${epic.summary ? `（${epic.summary}）` : ""}`,
      `用例：${ticket.useCase}`,
    ];
    if (ticket.targetPaths?.length) {
      lines.push(`涉及文件：${ticket.targetPaths.join("、")}`);
    }
    lines.push("验收标准清单：");
    for (const item of ticket.acceptance) {
      lines.push(`- [${item.checked ? "x" : " "}] ${item.text}`);
    }
    if (ticket.verifyCommand?.trim()) {
      lines.push(`验收命令：${ticket.verifyCommand.trim()}`);
    }
    if (ticket.uiVerify?.baselineNote?.trim()) {
      lines.push(`对比重点：${ticket.uiVerify.baselineNote.trim()}`);
    }
    lines.push(
      "",
      `当前处于母单 ${epic.id} 共享隔离工作树${project.isGitRepo ? `（分支 ${epicWt.branch}）` : ""}自动接力连跑模式：前序子单的改动已保存在当前工作树中，请直接在此基础上完成本单范围内的最小实现与自检。严禁执行 git commit、git push 或切换分支，保持改动留在工作树中供后续子单接力及最终统一总验收。`
    );
    return lines.join("\n") + attachmentBlock;
  }

  private buildResumePrompt(params: {
    project: ProjectRecord;
    epic: TicketEpicRecord;
    ticket: TeamTicketRecord;
    epicWt: WorktreeRecord;
  }): string {
    const { project, epic, ticket, epicWt } = params;
    const lines: string[] = [
      `[${ticket.id}] 上次执行因中断已停止，请继续完成本单。`,
      `请先核对当前工作树${project.isGitRepo ? `（分支 ${epicWt.branch}）` : ""}已有改动与进度，避免重复劳动，在此基础上完成剩余实现与自检。`,
    ];
    if (ticket.verifyCommand?.trim()) {
      lines.push(`验收命令：${ticket.verifyCommand.trim()}`);
    }
    lines.push(
      `严禁执行 git commit、git push 或切换分支，保持改动留在母单 ${epic.id} 共享隔离工作树中供后续子单接力及最终统一总验收。`
    );
    return lines.join("\n");
  }

  private async runLoop(
    key: string,
    controller: AbortController,
    projectId: string,
    epicId: string,
    baseWorktreeId?: string
  ): Promise<void> {
    const { signal } = controller;
    const processedInRun = new Set<string>();

    try {
      const initial = await this.tickets.loadEpicContext(projectId, epicId);
      if (signal.aborted || this.closing) {
        this.patchRun(key, controller, { status: "paused", lastError: undefined });
        return;
      }
      if (!initial.epic) {
        this.patchRun(key, controller, {
          status: "failed",
          lastError: `找不到母单 ${epicId}`,
        });
        return;
      }

      const currentRecord = this.records.get(key);
      let epicWt = await this.prepareEpicWorktree(
        initial.project,
        initial.epic,
        initial.siblings,
        currentRecord?.worktreeId,
        baseWorktreeId
      );
      if (signal.aborted || this.closing) {
        this.patchRun(key, controller, { status: "paused", lastError: undefined });
        return;
      }

      this.patchRun(key, controller, {
        worktreeId: epicWt.id,
        branch: initial.project.isGitRepo ? epicWt.branch : undefined,
      });

      let firstContext: typeof initial | undefined = initial;
      while (!signal.aborted && !this.closing) {
        const { project, epic, siblings } =
          firstContext ?? (await this.tickets.loadEpicContext(projectId, epicId));
        firstContext = undefined;
        if (signal.aborted || this.closing) {
          this.patchRun(key, controller, { status: "paused", lastError: undefined });
          return;
        }
        if (!epic) {
          this.patchRun(key, controller, {
            status: "failed",
            activeTicketId: undefined,
            activeSessionId: undefined,
            lastError: `母单 ${epicId} 已被移除`,
          });
          return;
        }

        const latestWt = this.store.getWorktree(epicWt.id);
        if (!latestWt || latestWt.status === "archived" || !existsSync(latestWt.path)) {
          throw new Error("母单共享隔离工作树不可用或已被移除");
        }
        epicWt = latestWt;

        const byId = new Map(siblings.map(t => [t.id, t]));
        const depsDone = (t: TeamTicketRecord) =>
          t.dependsOn.every(depId => byId.get(depId)?.status === "done");

        const nextTicket = siblings.find(
          t =>
            !processedInRun.has(t.id) &&
            this.isMine(t) &&
            (t.status === "open" || t.status === "in_progress") &&
            depsDone(t)
        );

        if (!nextTicket) {
          const remainingMine = siblings.filter(
            t => this.isMine(t) && (t.status === "open" || t.status === "in_progress")
          );
          if (remainingMine.length > 0) {
            const blockers = [
              ...new Set(
                remainingMine.flatMap(t =>
                  t.dependsOn.filter(depId => byId.get(depId)?.status !== "done")
                )
              ),
            ];
            this.patchRun(key, controller, {
              status: "paused",
              activeTicketId: undefined,
              activeSessionId: undefined,
              lastError: blockers.length
                ? `等待其他成员完成前置单（${blockers.join("、")}）`
                : "等待其他成员完成前置单",
            });
          } else {
            this.patchRun(key, controller, {
              status: "completed",
              activeTicketId: undefined,
              activeSessionId: undefined,
              lastError: undefined,
            });
          }
          return;
        }

        const agentConfig = this.resolveTicketAgent(nextTicket);
        let session = nextTicket.sessionId
          ? this.store.getAgentSession(nextTicket.sessionId)
          : undefined;

        const reusableSession = Boolean(
          session &&
          session.worktreeId === epicWt.id &&
          session.providerId === agentConfig.providerId &&
          session.surface === "chat"
        );
        const alreadyRunning = Boolean(reusableSession && session && this.sessions.isTurnRunning(session.id));

        if (reusableSession && session) {
          if (!alreadyRunning && session.policy !== agentConfig.policy) {
            try {
              session = this.sessions.updateSession({
                type: "session.update",
                sessionId: session.id,
                policy: agentConfig.policy,
                confirmFullAccess:
                  agentConfig.policy === "full-access" &&
                  agentConfig.defaultPolicy === "full-access",
              });
            } catch {
              // Keep existing valid session policy
            }
          }
        } else {
          session = (
            await this.sessions.createSession({
              worktreeId: epicWt.id,
              providerId: agentConfig.providerId,
              title: `[${nextTicket.id}] ${nextTicket.title}`,
              model: agentConfig.model,
              effort: agentConfig.effort,
              ...(agentConfig.fast !== undefined ? { fast: agentConfig.fast } : {}),
              botId: agentConfig.botId,
              policy: agentConfig.policy,
              surface: "chat",
            })
          ).session;
        }

        if (signal.aborted || this.closing) {
          this.patchRun(key, controller, { status: "paused", lastError: this.interruptedError() });
          return;
        }

        const claimedTicket = await this.tickets.bindAutoTicket({
          projectId,
          ticketId: nextTicket.id,
          fallbackAssignee: this.tickets.currentMemberName,
          worktreeId: epicWt.id,
          branch: project.isGitRepo ? epicWt.branch : undefined,
          sessionId: session.id,
        });

        if (signal.aborted || this.closing) {
          this.patchRun(key, controller, { status: "paused", lastError: this.interruptedError() });
          return;
        }

        this.patchRun(key, controller, {
          status: "running",
          worktreeId: epicWt.id,
          branch: project.isGitRepo ? epicWt.branch : undefined,
          activeTicketId: claimedTicket.id,
          activeSessionId: session.id,
          lastError: undefined,
        });

        let finishedSession: AgentSessionRecord | undefined;
        if (alreadyRunning) {
          finishedSession = await this.sessions.waitForTurnIdle(session.id, signal);
        } else {
          const priorMessages = reusableSession ? this.sessions.listMessages(session.id) : [];
          const priorAssistant = [...priorMessages].reverse().find(m => m.role === "assistant");
          const prompt =
            reusableSession && priorMessages.length > 0 && priorAssistant?.status === "aborted"
              ? this.buildResumePrompt({ project, epic, ticket: claimedTicket, epicWt })
              : await this.buildTicketPrompt({
                  project,
                  epic,
                  ticket: claimedTicket,
                  epicWt,
                });

          if (signal.aborted || this.closing) {
            this.patchRun(key, controller, { status: "paused", lastError: this.interruptedError() });
            return;
          }

          await this.sessions.sendMessage(session.id, prompt);
          finishedSession = await this.sessions.waitForTurnIdle(session.id, signal);
        }

        if (signal.aborted || this.closing) {
          this.sessions.abortTurn(session.id);
          await this.sessions.waitForTurnIdle(session.id);
          this.patchRun(key, controller, { status: "paused", lastError: this.interruptedError() });
          return;
        }

        const messages = this.sessions.listMessages(session.id);
        const lastMsg = [...messages].reverse().find(m => m.role === "assistant");
        const pendingApproval = (this.store.getSnapshot().agentApprovals ?? []).find(
          a => a.sessionId === session!.id
        );

        if (
          !finishedSession ||
          finishedSession.status === "error" ||
          pendingApproval ||
          !lastMsg ||
          lastMsg.status !== "completed"
        ) {
          const errReason =
            finishedSession?.lastError ||
            (pendingApproval
              ? `${claimedTicket.id} 等待人工确认：${pendingApproval.title}`
              : undefined) ||
            `${claimedTicket.id} 执行未完成`;
          this.patchRun(key, controller, {
            status: "failed",
            lastError: errReason,
          });
          return;
        }

        const latestContext = await this.tickets.loadEpicContext(projectId, epicId).catch(() => undefined);
        const freshTicket =
          latestContext?.siblings.find(t => t.id === claimedTicket.id) ?? claimedTicket;
        const verifyCmd = freshTicket.verifyCommand?.trim();
        if (verifyCmd) {
          const cmdRes = await runCommand(epicWt.path, verifyCmd, signal, 180_000);
          this.events.onWorktreeChanged?.(epicWt.id);
          if (signal.aborted || this.closing) {
            this.patchRun(key, controller, { status: "paused", lastError: this.interruptedError() });
            return;
          }
          if (!cmdRes.ok) {
            const summary = summarizeVerifyFailure(cmdRes.stderr, cmdRes.stdout);
            this.patchRun(key, controller, {
              status: "failed",
              lastError: `${claimedTicket.id} 验收命令失败 (exit ${cmdRes.exitCode})${summary ? `: ${summary}` : ""}`,
            });
            return;
          }
        }

        await this.tickets.completeAutoTicket(projectId, claimedTicket.id, t => this.isMine(t));
        processedInRun.add(claimedTicket.id);

        const prevCompleted = this.records.get(key)?.completedTicketIds ?? [];
        const completedTicketIds = prevCompleted.includes(claimedTicket.id)
          ? prevCompleted
          : [...prevCompleted, claimedTicket.id];
        this.patchRun(key, controller, {
          completedTicketIds,
          lastError: undefined,
        });
      }
    } catch (err) {
      if (signal.aborted || this.closing) {
        this.patchRun(key, controller, { status: "paused", lastError: this.interruptedError() });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.patchRun(key, controller, {
        status: "failed",
        lastError: message,
      });
    }
  }
}
