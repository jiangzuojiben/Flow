import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { agentPolicy, buildEpicWorkspaceNaming } from "@flow/shared";
import type {
  AgentPermission,
  AgentProviderId,
  AgentSessionRecord,
  EpicAutoRunRecord,
  EpicDeliveryState,
  ProjectRecord,
  TeamTicketRecord,
  TicketEpicRecord,
  WorktreeRecord,
} from "@flow/shared";
import type { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import type { GitWorktreeManager } from "../git/worktreeManager.js";
import { resolveIsolatedAutoPolicy, type AgentSessionService } from "../sessions/agentSessionService.js";
import { requireProjectBot, resolveBotRuntime } from "../projectSpace/botRuntime.js";
import { createTicketWorktree } from "../projectSpace/worktreeSetup.js";
import { runCommand } from "../workflow/runCommand.js";
import { EpicDeliveryService } from "./epicDeliveryService.js";
import type { TicketService } from "./ticketService.js";
import {
  cleanVerifyOutput,
  formatVerifyFailureLog,
  summarizeVerifyFailure,
  TicketVerifyService,
} from "./ticketVerifyService.js";
import {
  autoCaptureTicketVisualReview,
  VISUAL_REVIEW_ROOT_DIR,
  visualReviewDirForTicket,
} from "../uiReview/artifacts.js";
import {
  hasTicketBeforeVisualSnapshot,
  runProjectVisualVerify,
} from "../uiReview/visualVerify.js";

export { cleanVerifyOutput, formatVerifyFailureLog, summarizeVerifyFailure };

const VISUAL_FILE_EXTENSION_RE =
  /\.(?:tsx|jsx|css|scss|sass|less|html|htm|vue|svelte|astro|tscn|tres|gd|shader|gdshader|glsl|hlsl|wgsl|frag|vert|uxml|uss|xaml|qml|qss|svg)$/i;
const VISUAL_TITLE_CN_RE =
  /(?:界面|样式|渲染|表格|弹窗|视觉|视图|布局|页面|画廊|面板|交互|组件|菜单|侧边栏|工具栏|导航|卡片|图标|配色|主题|动画|贴图|着色器|截图|效果图|对比图|看板|抽屉|对话框)/;
const VISUAL_TITLE_EN_RE =
  /(?:^|[^a-z0-9])(?:ui|ux|hud|css|modal|dialog|drawer|layout|theme|shader|canvas|visual|screenshot|frontend|webview)(?=$|[^a-z0-9])/i;
const VISUAL_TAG_RE = /^(?:ui|ux|visual|frontend|css|界面|视觉|样式|渲染|前端)$/i;

export function isVisualTicketPath(filePath: string): boolean {
  const trimmed = filePath.trim().replaceAll("\\", "/");
  return Boolean(trimmed) && VISUAL_FILE_EXTENSION_RE.test(trimmed);
}

export function isVisualReviewTicket(
  ticket: Pick<TeamTicketRecord, "title" | "uiVerify" | "targetPaths" | "tags">,
  changedPaths?: Iterable<string>,
): boolean {
  if (ticket.uiVerify) return true;
  if (ticket.targetPaths?.some(p => isVisualTicketPath(p))) return true;
  if (changedPaths) {
    for (const p of changedPaths) {
      if (isVisualTicketPath(p)) return true;
    }
  }
  const title = ticket.title?.trim() ?? "";
  if (title && (VISUAL_TITLE_CN_RE.test(title) || VISUAL_TITLE_EN_RE.test(title))) {
    return true;
  }
  if (ticket.tags?.some(tag => VISUAL_TAG_RE.test(tag.trim()))) {
    return true;
  }
  return false;
}

export function buildVisualReviewPromptBlock(ticketId: string, visualVerifyCommand?: string): string {
  let dir: string;
  try {
    dir = `${visualReviewDirForTicket(ticketId)}/`;
  } catch {
    dir = `${VISUAL_REVIEW_ROOT_DIR}/${ticketId.trim()}/`;
  }
  const lines = [
    "视觉验收留图与看图自检要求：",
    `- 本单涉及视觉/UI/渲染改动，请将真实运行效果图（PNG/JPEG/WebP）保存到工作区临时目录 \`${dir}\`（该目录在自动提交时会自动排除，不会污染 Git 仓库，交单前会自动采集并挂载到本单的视觉验收面板）。`,
    "- 如需展示改动前后对比，请按同名成对命名 `<场景名>-before.png` 与 `<场景名>-after.png`（自动配对为 Before/After 对比项）；其余效果图按清晰场景名保存即可（自动归入多图画廊）。",
  ];
  if (visualVerifyCommand?.trim()) {
    lines.push(
      `- 本项目已配置视觉采集命令 \`${visualVerifyCommand.trim()}\`（Flow 会在改前/改后自动注入 \`FLOW_TICKET_ID\`、\`FLOW_VISUAL_DIR\` 与 \`FLOW_VISUAL_PHASE\`（before/after）执行基线与改后采图并配对入库；你也可在自检阶段先运行该命令生成快照）。`,
    );
  }
  lines.push("- 保存截图后请务必自行看图核对，确认布局、文字、控件与渲染内容无重叠、无裁切、无错位或异常空白后再结束本轮。");
  return lines.join("\n");
}

function epicKey(projectId: string, epicId: string): string {
  return `${projectId}:${epicId}`;
}

export function isWindowsCodexSandboxed(
  providerId: AgentProviderId,
  policy: AgentPermission,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" && providerId === "codex" && (policy === "worktree_write" || policy === "auto");
}

const WINDOWS_CODEX_SANDBOX_HINT =
  "Windows 沙箱提示：当前会话运行在受限的 workspace-write 沙箱内，Vitest / esbuild / Git / Playwright 等嵌套子进程命令可能会触发 spawn EPERM。若遇到 spawn EPERM，请勿编写临时配置文件或在工作树中新增绕过脚本；请先确保代码实现和单进程类型检查（如 npm run typecheck）无误，直接结束本轮，由 Flow 宿主机自动执行验收命令并在失败时回传错误日志。";

const MAX_ATTACHMENT_TEXT_CHARS = 12_000;
const DEFAULT_MAX_VERIFY_RETRIES = 2;

export interface EpicAutoRunnerOptions {
  maxVerifyRetries?: number;
  runVerifyCommand?: typeof runCommand;
  delivery?: Pick<EpicDeliveryService, "getPolicy" | "finishAutoRun"> &
    Partial<Pick<EpicDeliveryService, "getTrainEntry">>;
  ticketVerify?: TicketVerifyService;
}

export class EpicAutoRunner {
  private readonly records = new Map<string, EpicAutoRunRecord>();
  private readonly runningTasks = new Map<
    string,
    { controller: AbortController; promise: Promise<void> }
  >();
  private closing = false;

  private readonly maxVerifyRetries: number;
  private readonly runVerifyCommand: typeof runCommand;
  private readonly delivery: Pick<EpicDeliveryService, "getPolicy" | "finishAutoRun"> &
    Partial<Pick<EpicDeliveryService, "getTrainEntry">>;
  private readonly ticketVerify: TicketVerifyService;

  constructor(
    private readonly store: FlowSqliteStore,
    private readonly tickets: TicketService,
    private readonly worktrees: GitWorktreeManager,
    private readonly sessions: AgentSessionService,
    private readonly adapters: AgentAdapterRegistry,
    private readonly events: {
      onStateChanged: () => void;
      onWorktreeChanged?: (worktreeId: string) => void;
    },
    options?: EpicAutoRunnerOptions,
  ) {
    this.maxVerifyRetries = Math.max(0, options?.maxVerifyRetries ?? DEFAULT_MAX_VERIFY_RETRIES);
    this.runVerifyCommand = options?.runVerifyCommand ?? runCommand;
    this.delivery = options?.delivery ?? new EpicDeliveryService(store, worktrees);
    this.ticketVerify = options?.ticketVerify ?? new TicketVerifyService(store, {
      runCommand: this.runVerifyCommand,
      onWorktreeChanged: events.onWorktreeChanged,
    });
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
    return Array.from(this.records.values())
      .map(record => {
        const train = this.delivery.getTrainEntry?.({ projectId: record.projectId, epicId: record.epicId });
        return train ? { ...record, train } : record;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  isWorktreeBusy(worktreeId: string, owner?: EpicAutoRunRecord): boolean {
    for (const [key, record] of this.records.entries()) {
      if (
        record !== owner && record.worktreeId === worktreeId &&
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
    checkpointDirty?: boolean;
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
    const prev = this.records.get(key);
    const retryDelivery = !params.ifHasMineOnly && (prev?.status === "paused" || prev?.status === "failed") &&
      snap.worktrees.some(w => w.id === prev.worktreeId && w.status !== "archived" && existsSync(w.path)) &&
      siblings.some(t => t.id === prev.completedTicketIds.at(-1) && this.isMine(t) &&
        t.worktreeId === prev.worktreeId && (t.status === "in_review" || t.status === "done"));
    const reusableWt = !hasPendingMine && !retryDelivery && !params.ifHasMineOnly && params.checkpointDirty === true && project.isGitRepo
      ? this.resolveReusableIsolatedWorktree(project, siblings, prev?.worktreeId)
      : undefined;
    const canCheckpointCompleted = Boolean(
      reusableWt &&
      this.tickets.findDirtyCheckpointCandidate({
        wt: reusableWt,
        epicId: params.epicId,
        siblings,
        completedTicketIds: prev?.completedTicketIds,
        isMine: t => this.isMine(t),
        allowCommittedFallback: true,
      })
    );
    if (!hasPendingMine && !retryDelivery && !canCheckpointCompleted) {
      if (params.ifHasMineOnly) return undefined;
      throw new Error("当前母单没有待执行的本人子单");
    }

    const priorPromise = active?.promise;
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
      verifiedHead: prev?.verifiedHead,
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
        params.baseWorktreeId,
        params.checkpointDirty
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
    signal: AbortSignal,
    currentWorktreeId?: string,
    baseWorktreeId?: string
  ): Promise<{ worktree: WorktreeRecord; created: boolean }> {
    const reusable = this.resolveReusableIsolatedWorktree(project, siblings, currentWorktreeId);
    if (reusable) return { worktree: reusable, created: false };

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
      return { worktree: base, created: false };
    }

    const naming = buildEpicWorkspaceNaming(epic, siblings);
    const worktree = await createTicketWorktree(this.store, this.worktrees, {
      project,
      name: naming.workspaceName,
      branchSlug: naming.branchStem,
      parentWorktreeId: base.id,
      baseRef: base.branch,
      comment: `${epic.id} · ${epic.title}`,
    }, signal);
    return { worktree, created: true };
  }

  private resolveTicketAgent(ticket: TeamTicketRecord, projectId: string): {
    providerId: AgentProviderId;
    model?: string;
    effort?: string;
    fast?: boolean;
    botId?: string;
    policy: AgentPermission;
    defaultPolicy: AgentPermission;
  } {
    const spec = ticket.agentSpec;
    const settings = this.adapters.settings.settings;
    if (spec?.botId) {
      const bot = requireProjectBot(this.store, spec.botId, projectId);
      const runtime = resolveBotRuntime(bot, this.adapters.settings, spec);
      return { ...runtime, botId: bot.id, defaultPolicy: agentPolicy(settings, runtime.providerId, "chat") };
    }
    const providerId = this.tickets.resolveTicketProvider(spec?.providerId);
    const assigned = spec?.providerId === providerId ? spec : undefined;
    return {
      providerId,
      model: assigned?.model,
      effort: assigned?.effort,
      fast: providerId === "codex" ? assigned?.fast : undefined,
      policy: resolveIsolatedAutoPolicy(settings, providerId),
      defaultPolicy: agentPolicy(settings, providerId, "chat"),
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
    windowsCodexSandboxed?: boolean;
    changedPaths?: Iterable<string>;
  }): Promise<string> {
    const { project, epic, ticket, epicWt, windowsCodexSandboxed, changedPaths } = params;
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
    if (isVisualReviewTicket(ticket, changedPaths)) {
      lines.push("", buildVisualReviewPromptBlock(ticket.id, project.visualVerifyCommand));
    }
    lines.push(
      "",
      `当前处于母单 ${epic.id} 共享隔离工作树${project.isGitRepo ? `（分支 ${epicWt.branch}）` : ""}自动接力连跑模式：前序子单的改动已保存在当前工作树中，请直接在此基础上完成本单范围内的最小实现与自检。严禁执行 git commit、git push 或切换分支，保持改动留在工作树中供后续子单接力及最终统一总验收。`
    );
    if (windowsCodexSandboxed) {
      lines.push("", WINDOWS_CODEX_SANDBOX_HINT);
    }
    return lines.join("\n") + attachmentBlock;
  }

  private buildResumePrompt(params: {
    project: ProjectRecord;
    epic: TicketEpicRecord;
    ticket: TeamTicketRecord;
    epicWt: WorktreeRecord;
    windowsCodexSandboxed?: boolean;
    changedPaths?: Iterable<string>;
  }): string {
    const { project, epic, ticket, epicWt, windowsCodexSandboxed, changedPaths } = params;
    const lines: string[] = [
      `[${ticket.id}] 上次执行因中断已停止，请继续完成本单。`,
      `请先核对当前工作树${project.isGitRepo ? `（分支 ${epicWt.branch}）` : ""}已有改动与进度，避免重复劳动，在此基础上完成剩余实现与自检。`,
    ];
    if (ticket.verifyCommand?.trim()) {
      lines.push(`验收命令：${ticket.verifyCommand.trim()}`);
    }
    if (isVisualReviewTicket(ticket, changedPaths)) {
      lines.push("", buildVisualReviewPromptBlock(ticket.id, project.visualVerifyCommand));
    }
    lines.push(
      `严禁执行 git commit、git push 或切换分支，保持改动留在母单 ${epic.id} 共享隔离工作树中供后续子单接力及最终统一总验收。`
    );
    if (windowsCodexSandboxed) {
      lines.push("", WINDOWS_CODEX_SANDBOX_HINT);
    }
    return lines.join("\n");
  }

  private buildVerifyRetryPrompt(params: {
    epic: TicketEpicRecord;
    ticket: TeamTicketRecord;
    verifyCmd: string;
    exitCode: number;
    stderr: string;
    stdout: string;
    attempt: number;
    maxRetries: number;
    windowsCodexSandboxed?: boolean;
  }): string {
    const { epic, ticket, verifyCmd, exitCode, stderr, stdout, attempt, maxRetries, windowsCodexSandboxed } = params;
    const lines: string[] = [
      `[${ticket.id}] Flow 宿主机执行验收命令失败（退出码 ${exitCode}），进入第 ${attempt}/${maxRetries} 次自动修复。`,
      `验收命令：${verifyCmd}`,
      "",
      "宿主机真实错误日志如下：",
      formatVerifyFailureLog(stderr, stdout),
      "",
      `请直接定位并修复上述报错根因，不要改动无关文件；严禁执行 git commit、git push 或切换分支，保持改动留在母单 ${epic.id} 共享隔离工作树中。修复完成后结束本轮，Flow 宿主机将自动重新执行验收命令。`,
    ];
    if (windowsCodexSandboxed) {
      lines.push("", WINDOWS_CODEX_SANDBOX_HINT);
    }
    return lines.join("\n");
  }

  private async verify(wt: WorktreeRecord, command: string | undefined, label: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!command?.trim()) return;
    const result = await this.runVerifyCommand(wt.path, command.trim(), signal, 180_000);
    this.events.onWorktreeChanged?.(wt.id);
    signal.throwIfAborted();
    if (!result.ok) {
      const summary = summarizeVerifyFailure(result.stderr, result.stdout);
      return `${label}失败 (exit ${result.exitCode})${summary ? `: ${summary}` : ""}`;
    }
  }

  private requestDecision(delivery: EpicDeliveryState, sessionId: string, reason: string) {
    const { projectId, epicId, branch, baseBranch, conflictFiles } = delivery;
    const title = `${epicId} · ${delivery.cleanupError ? "工作树清理" : "自动合入"}需要人工处理`;
    if (this.store.getSnapshot().decisionGates.some(g => g.projectId === projectId &&
        g.sourceType === "session" && g.sourceId === sessionId && g.title === title && g.status === "needs_you")) return;
    this.store.insertDecisionGate({
      id: randomUUID(), projectId, sourceType: "session", sourceId: sessionId, title,
      question: `${reason} 请核对后手动处理。`,
      evidenceSummary: [branch && baseBranch ? `${branch} → ${baseBranch}` : branch,
        ...conflictFiles].filter(Boolean).join("\n"),
      options: [{ id: "manual", label: "我来处理", recommended: true }, { id: "defer", label: "暂缓处理" }],
      status: "needs_you", createdAt: new Date().toISOString(),
    });
  }

  private async finishEpic(key: string, controller: AbortController, wt: WorktreeRecord, siblings: TeamTicketRecord[]) {
    const run = this.records.get(key)!;
    const { signal } = controller;
    const policy = this.delivery.getPolicy(run);
    const failure = await this.verify(wt, policy.verifyCommand, `${run.epicId} 母单总检`, signal);
    signal.throwIfAborted();
    const last = siblings.find(t => t.id === run.completedTicketIds.at(-1));
    const canLand = !failure && !!run.verifiedHead && !!last && siblings.every(t => t.status === "done" ||
      (t.status === "in_review" && this.isMine(t) && run.completedTicketIds.includes(t.id)));
    const delivery = await this.delivery.finishAutoRun({
      run, policy, signal,
      verifiedTickets: canLand ? new Map(siblings.map(t => [t.id, t.updatedAt])) : undefined,
    });
    if (delivery.status !== "landed") signal.throwIfAborted();
    if (failure) {
      this.patchRun(key, controller, { status: "failed", lastError: failure, delivery });
      return;
    }
    const reason = delivery.cleanupError ?? delivery.reason;
    if (policy.autoLand && canLand && reason && delivery.status !== "no_changes") {
      const sessionId = last?.sessionId ?? run.activeSessionId;
      if (sessionId && !delivery.gateId) this.requestDecision(delivery, sessionId, reason);
      this.patchRun(key, controller, { status: "paused", lastError: reason, delivery });
      return;
    }
    this.patchRun(key, controller, {
      status: "completed", activeTicketId: undefined, activeSessionId: undefined, lastError: undefined, delivery,
    });
  }

  private async checkpointDirtyPriorTicket(params: {
    key: string;
    controller: AbortController;
    epic: TicketEpicRecord;
    epicWt: WorktreeRecord;
    siblings: TeamTicketRecord[];
    checkout: { head: string; dirty: boolean };
    checkpointDirty?: boolean;
  }): Promise<{ head: string; dirty: boolean }> {
    const { key, controller, epic, epicWt, siblings, checkout, checkpointDirty } = params;
    const { signal } = controller;

    if (!checkout.dirty) return checkout;
    if (checkpointDirty === false) {
      throw new Error("母单隔离工作树已有未提交的改动，请先核对再开始下一张子单。");
    }

    const currentRun = this.records.get(key);
    const priorTicket = this.tickets.findDirtyCheckpointCandidate({
      wt: epicWt,
      epicId: epic.id,
      siblings,
      completedTicketIds: currentRun?.completedTicketIds,
      isMine: t => this.isMine(t),
      allowCommittedFallback: checkpointDirty === true,
    });

    if (!priorTicket) {
      throw new Error(
        checkpointDirty === true
          ? "母单隔离工作树存在未提交改动，但找不到可收口的前序已完成子单，请先手动核对或提交。"
          : "母单隔离工作树已有未提交的改动，请先核对再开始下一张子单。"
      );
    }

    const priorCheckout = await this.tickets.checkAutoCheckout(epicWt, priorTicket);
    signal.throwIfAborted();
    if (!priorCheckout.dirty) return priorCheckout;

    const priorVerifyFailure = await this.verify(
      epicWt,
      priorTicket.verifyCommand,
      `${priorTicket.id} 收口前校验`,
      signal,
    );
    signal.throwIfAborted();
    if (priorVerifyFailure) {
      throw new Error(`${priorVerifyFailure}，已拒绝自动收口提交。`);
    }

    const latestContext = await this.tickets.loadEpicContext(epic.projectId, epic.id);
    signal.throwIfAborted();
    const freshPrior = latestContext.siblings.find(t => t.id === priorTicket.id);
    if (!freshPrior || (freshPrior.status !== "done" && freshPrior.status !== "in_review")) {
      throw new Error(`${priorTicket.id} 状态已变化，已取消自动收口提交，请先核对。`);
    }

    const checkpointHead = await this.tickets.commitAutoTicket(
      epicWt,
      freshPrior,
      priorCheckout.head,
      signal,
      { allowCompleted: true },
    );
    this.events.onWorktreeChanged?.(epicWt.id);
    signal.throwIfAborted();

    const prevCompleted = this.records.get(key)?.completedTicketIds ?? [];
    const completedTicketIds = prevCompleted.includes(freshPrior.id)
      ? prevCompleted
      : [...prevCompleted, freshPrior.id];
    this.patchRun(key, controller, {
      completedTicketIds,
      verifiedHead: checkpointHead,
      lastError: undefined,
    });

    return { head: checkpointHead, dirty: false };
  }

  private async runLoop(
    key: string,
    controller: AbortController,
    projectId: string,
    epicId: string,
    baseWorktreeId?: string,
    checkpointDirty?: boolean
  ): Promise<void> {
    const { signal } = controller;
    const processedInRun = new Set<string>();
    let checkpointedDirty = false;

    try {
      let epicWt: WorktreeRecord | undefined;
      let firstLoad = true;
      while (!signal.aborted && !this.closing) {
        const { project, epic, siblings } = await this.tickets.loadEpicContext(projectId, epicId);
        const isFirstLoad = firstLoad;
        firstLoad = false;
        if (signal.aborted || this.closing) {
          this.patchRun(key, controller, { status: "paused", lastError: undefined });
          return;
        }
        if (!epic) {
          this.patchRun(key, controller, {
            status: "failed",
            activeTicketId: undefined,
            activeSessionId: undefined,
            lastError: isFirstLoad ? `找不到母单 ${epicId}` : `母单 ${epicId} 已被移除`,
          });
          return;
        }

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
            if (!epicWt) {
              const prepared = await this.prepareEpicWorktree(
                project,
                epic,
                siblings,
                signal,
                this.records.get(key)?.worktreeId,
                baseWorktreeId
              );
              epicWt = prepared.worktree;
              signal.throwIfAborted();
              this.patchRun(key, controller, {
                worktreeId: epicWt.id,
                branch: project.isGitRepo ? epicWt.branch : undefined,
              });
            }
            const latestWt = this.store.getWorktree(epicWt.id);
            if (!latestWt || latestWt.status === "archived" || !existsSync(latestWt.path)) {
              throw new Error("母单共享隔离工作树不可用或已被移除");
            }
            epicWt = latestWt;
            if (project.isGitRepo && processedInRun.size === 0 && !checkpointedDirty && checkpointDirty !== false) {
              const currentRun = this.records.get(key);
              const candidate = this.tickets.findDirtyCheckpointCandidate({
                wt: epicWt,
                epicId: epic.id,
                siblings,
                completedTicketIds: currentRun?.completedTicketIds,
                isMine: t => this.isMine(t),
                allowCommittedFallback: checkpointDirty === true,
              });
              if (candidate) {
                const candidateCheckout = await this.tickets.checkAutoCheckout(epicWt, candidate);
                signal.throwIfAborted();
                if (candidateCheckout.dirty) {
                  await this.checkpointDirtyPriorTicket({
                    key,
                    controller,
                    epic,
                    epicWt,
                    siblings,
                    checkout: candidateCheckout,
                    checkpointDirty,
                  });
                  checkpointedDirty = true;
                }
              }
            }
            await this.finishEpic(key, controller, epicWt, siblings);
          }
          return;
        }

        // A blocked epic or an invalid Bot must not start setup commands.
        const agentConfig = this.resolveTicketAgent(nextTicket, project.id);
        let justCreatedEpicWt = false;
        if (!epicWt) {
          const prepared = await this.prepareEpicWorktree(
            project,
            epic,
            siblings,
            signal,
            this.records.get(key)?.worktreeId,
            baseWorktreeId
          );
          epicWt = prepared.worktree;
          justCreatedEpicWt = prepared.created;
          signal.throwIfAborted();
          this.patchRun(key, controller, {
            worktreeId: epicWt.id,
            branch: project.isGitRepo ? epicWt.branch : undefined,
          });
        }
        const latestWt = this.store.getWorktree(epicWt.id);
        if (!latestWt || latestWt.status === "archived" || !existsSync(latestWt.path)) {
          throw new Error("母单共享隔离工作树不可用或已被移除");
        }
        epicWt = latestWt;

        let checkout = project.isGitRepo ? await this.tickets.checkAutoCheckout(epicWt, nextTicket) : undefined;
        signal.throwIfAborted();
        if (checkout && processedInRun.size && checkout.head !== this.records.get(key)?.verifiedHead) {
          throw new Error("母单隔离工作树在两张子单之间出现了其他提交，请先核对。");
        }
        const resumingInProgress = nextTicket.status === "in_progress" && nextTicket.worktreeId === epicWt.id;
        if (checkout?.dirty && !resumingInProgress && !justCreatedEpicWt) {
          if (processedInRun.size === 0 && !checkpointedDirty) {
            checkout = await this.checkpointDirtyPriorTicket({
              key,
              controller,
              epic,
              epicWt,
              siblings,
              checkout,
              checkpointDirty,
            });
            checkpointedDirty = true;
          } else {
            throw new Error("母单隔离工作树已有未提交的改动，请先核对再开始下一张子单。");
          }
        }

        const allowIsolatedFullAccess =
          agentConfig.policy === "full-access" &&
          (agentConfig.defaultPolicy === "full-access" ||
            Boolean(this.adapters.settings.settings.isolatedAutoFullAccess));
        const windowsCodexSandboxed = isWindowsCodexSandboxed(agentConfig.providerId, agentConfig.policy);
        let session = nextTicket.sessionId
          ? this.store.getAgentSession(nextTicket.sessionId)
          : undefined;

        const reusableSession = Boolean(
          session &&
          session.worktreeId === epicWt.id &&
          session.providerId === agentConfig.providerId &&
          session.botId === agentConfig.botId &&
          session.surface === "chat"
        );
        const alreadyRunning = Boolean(reusableSession && session && this.sessions.isTurnRunning(session.id));

        if (reusableSession && session) {
          if (!alreadyRunning && session.policy !== agentConfig.policy && !(session.botId && session.policy === "plan_readonly")) {
            try {
              session = this.sessions.updateSession({
                type: "session.update",
                sessionId: session.id,
                policy: agentConfig.policy,
                confirmFullAccess: allowIsolatedFullAccess,
              });
            } catch {
              // Keep existing valid session policy
            }
          }
        } else {
          // Let session creation resolve the original recommendation and report any fallback.
          const config = nextTicket.agentSpec?.botId ? nextTicket.agentSpec : agentConfig;
          const created = await this.sessions.createSession({
            worktreeId: epicWt.id,
            providerId: config.providerId,
            title: `[${nextTicket.id}] ${nextTicket.title}`,
            model: config.model,
            effort: config.effort,
            ...(config.fast !== undefined ? { fast: config.fast } : {}),
            botId: config.botId,
            policy: agentConfig.policy,
            confirmFullAccess: allowIsolatedFullAccess,
            surface: "chat",
          });
          session = created.session;
          if (created.warning) {
            this.store.insertSessionMessage({
              id: randomUUID(),
              sessionId: session.id,
              role: "system",
              source: "chat",
              content: created.warning,
              toolEvents: [],
              status: "completed",
              createdAt: session.createdAt,
            });
          }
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
        let priorMessageIds: Set<string> | undefined;
        if (alreadyRunning) {
          finishedSession = await this.sessions.waitForTurnIdle(session.id, signal);
        } else {
          const priorMessages = reusableSession ? this.sessions.listMessages(session.id) : [];
          priorMessageIds = new Set<string>();
          for (const msg of priorMessages) {
            if (typeof msg.id === "string" && msg.id) priorMessageIds.add(msg.id);
          }
          let changedPaths: string[] | undefined;
          if (checkout?.dirty && project.isGitRepo && typeof this.worktrees.listDirtyFiles === "function") {
            try {
              changedPaths = await this.worktrees.listDirtyFiles(epicWt.path);
            } catch {
              // Ignore git status failures when probing changed paths for prompt hints
            }
          }
          const priorAssistant = [...priorMessages].reverse().find(m => m.role === "assistant");
          const prompt =
            reusableSession && priorMessages.length > 0 && priorAssistant?.status === "aborted"
              ? this.buildResumePrompt({
                  project,
                  epic,
                  ticket: claimedTicket,
                  epicWt,
                  windowsCodexSandboxed,
                  changedPaths,
                })
              : await this.buildTicketPrompt({
                  project,
                  epic,
                  ticket: claimedTicket,
                  epicWt,
                  windowsCodexSandboxed,
                  changedPaths,
                });

          if (signal.aborted || this.closing) {
            this.patchRun(key, controller, { status: "paused", lastError: this.interruptedError() });
            return;
          }

          const hasPriorTurn = priorMessages.some(m => m.role === "user" || m.role === "assistant");
          const shouldCaptureBefore = Boolean(
            !hasPriorTurn &&
            !(resumingInProgress && checkout?.dirty) &&
            project.visualVerifyCommand?.trim() &&
            isVisualReviewTicket(claimedTicket, changedPaths) &&
            !hasTicketBeforeVisualSnapshot(epicWt.path, claimedTicket.id),
          );
          if (shouldCaptureBefore) {
            try {
              const beforeRes = await runProjectVisualVerify(
                this.store,
                {
                  type: "uiReview.visualVerify.run",
                  projectId,
                  ticketId: claimedTicket.id,
                  worktreeId: epicWt.id,
                },
                {
                  signal,
                  sessionId: session.id,
                  phase: "before",
                  skipMount: true,
                  runner: this.runVerifyCommand,
                  onWorktreeChanged: this.events.onWorktreeChanged,
                },
              );
              if (!beforeRes.ok) {
                console.warn(
                  `自动执行 ${claimedTicket.id} 改前 Before 视觉基线采集失败 (exit ${beforeRes.exitCode})，已忽略并继续执行单子`,
                  beforeRes.stderr || beforeRes.stdout,
                );
              }
            } catch (err) {
              if (signal.aborted || this.closing) throw err;
              console.warn(`自动执行 ${claimedTicket.id} 改前 Before 视觉基线采集异常，已忽略并继续执行单子`, err);
            }
          }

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

        const verifyTurnCompleted = (turnSession: AgentSessionRecord | undefined) => {
          const messages = this.sessions.listMessages(session!.id);
          const lastMsg = [...messages].reverse().find(m => m.role === "assistant");
          const pendingApproval = (this.store.getSnapshot().agentApprovals ?? []).find(
            a => a.sessionId === session!.id
          );
          if (
            !turnSession ||
            turnSession.status === "error" ||
            pendingApproval ||
            !lastMsg ||
            lastMsg.status !== "completed"
          ) {
            const errReason =
              turnSession?.lastError ||
              (pendingApproval
                ? `${claimedTicket.id} 等待人工确认：${pendingApproval.title}`
                : undefined) ||
              `${claimedTicket.id} 执行未完成`;
            this.patchRun(key, controller, {
              status: "failed",
              lastError: errReason,
            });
            return false;
          }
          return true;
        };

        if (!verifyTurnCompleted(finishedSession)) {
          return;
        }

        const latestContext = await this.tickets.loadEpicContext(projectId, epicId);
        const freshTicket = latestContext.siblings.find(t => t.id === claimedTicket.id);
        if (!freshTicket || !this.isMine(freshTicket) || freshTicket.sessionId !== session.id) {
          throw new Error(`${claimedTicket.id} 已被移除或重新分配，请核对后继续。`);
        }
        const verifyCmd = freshTicket.verifyCommand?.trim();
        if (verifyCmd) {
          for (let attempt = 0; attempt <= this.maxVerifyRetries; attempt += 1) {
            const verifyOutcome = await this.ticketVerify.runForAutoRun({
              project,
              ticket: freshTicket,
              worktree: epicWt,
              command: verifyCmd,
              signal,
              timeoutMs: 180_000,
              runner: this.runVerifyCommand,
            });
            if (signal.aborted || this.closing || verifyOutcome.cancelled) {
              this.patchRun(key, controller, { status: "paused", lastError: this.interruptedError() });
              return;
            }
            const cmdRes = verifyOutcome.commandResult ?? {
              ok: verifyOutcome.verification.status === "passed",
              exitCode: verifyOutcome.verification.exitCode ?? 1,
              stdout: "",
              stderr: verifyOutcome.verification.outputLog,
            };
            if (cmdRes.ok) {
              break;
            }
            const summary = summarizeVerifyFailure(cmdRes.stderr, cmdRes.stdout);
            if (attempt >= this.maxVerifyRetries) {
              this.patchRun(key, controller, {
                status: "failed",
                lastError: `${claimedTicket.id} 验收命令失败 (exit ${cmdRes.exitCode})${summary ? `: ${summary}` : ""}`,
              });
              return;
            }
            const retryPrompt = this.buildVerifyRetryPrompt({
              epic,
              ticket: claimedTicket,
              verifyCmd,
              exitCode: cmdRes.exitCode,
              stderr: cmdRes.stderr,
              stdout: cmdRes.stdout,
              attempt: attempt + 1,
              maxRetries: this.maxVerifyRetries,
              windowsCodexSandboxed,
            });
            await this.sessions.sendMessage(session.id, retryPrompt);
            const healedSession = await this.sessions.waitForTurnIdle(session.id, signal);
            if (signal.aborted || this.closing) {
              this.sessions.abortTurn(session.id);
              await this.sessions.waitForTurnIdle(session.id);
              this.patchRun(key, controller, { status: "paused", lastError: this.interruptedError() });
              return;
            }
            if (!verifyTurnCompleted(healedSession)) {
              return;
            }
          }
        }

        const freshProject = latestContext.project ?? this.store.getProject(projectId) ?? project;
        let postTurnChangedPaths: string[] | undefined;
        if (freshProject.isGitRepo && typeof this.worktrees.listDirtyFiles === "function") {
          try {
            postTurnChangedPaths = await this.worktrees.listDirtyFiles(epicWt.path);
          } catch {
            // Ignore git status failures when probing changed paths for visual verify
          }
        }
        const shouldRunVisualVerify = Boolean(
          freshProject.visualVerifyCommand?.trim() &&
          isVisualReviewTicket(freshTicket, postTurnChangedPaths),
        );
        let visualCaptured = false;
        if (shouldRunVisualVerify) {
          try {
            const visualRes = await runProjectVisualVerify(
              this.store,
              {
                type: "uiReview.visualVerify.run",
                projectId,
                ticketId: freshTicket.id,
                worktreeId: epicWt.id,
              },
              {
                signal,
                sessionId: session.id,
                priorMessageIds,
                phase: "after",
                runner: this.runVerifyCommand,
                onWorktreeChanged: this.events.onWorktreeChanged,
              },
            );
            visualCaptured = true;
            if (!visualRes.ok) {
              console.warn(
                `自动执行 ${freshTicket.id} 视觉采集命令失败 (exit ${visualRes.exitCode})，已忽略并继续交单`,
                visualRes.stderr || visualRes.stdout,
              );
            }
          } catch (err) {
            if (signal.aborted || this.closing) throw err;
            console.warn(`自动执行 ${freshTicket.id} 视觉采集命令异常，已回退至静默采集`, err);
          }
        }
        if (!visualCaptured) {
          try {
            await autoCaptureTicketVisualReview(this.store, {
              projectId,
              ticketId: freshTicket.id,
              worktreeId: epicWt.id,
              sessionId: session.id,
              priorMessageIds,
            });
          } catch (err) {
            console.warn(`自动采集 ${freshTicket.id} 视觉验收图失败，已忽略并继续交单`, err);
          }
        }
        signal.throwIfAborted();

        let verifiedHead: string | undefined;
        if (checkout) {
          verifiedHead = await this.tickets.commitAutoTicket(epicWt, freshTicket, checkout.head, signal);
          this.events.onWorktreeChanged?.(epicWt.id);
        }
        signal.throwIfAborted();
        await this.tickets.completeAutoTicket(projectId, claimedTicket.id, t => this.isMine(t));
        processedInRun.add(claimedTicket.id);

        const prevCompleted = this.records.get(key)?.completedTicketIds ?? [];
        const completedTicketIds = [...prevCompleted.filter(id => id !== claimedTicket.id), claimedTicket.id];
        this.patchRun(key, controller, {
          completedTicketIds,
          verifiedHead,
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
