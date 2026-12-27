import { randomUUID } from "node:crypto";
import { AGENT_CATALOG, agentPermissions, agentPolicy, agentSurface, canLaunch, supportsEffort, supportsImages } from "@flow/shared";
import type {
  AgentProviderId,
  AgentSessionRecord,
  AgentSettings,
  AgentStreamEvent,
  AppStateSnapshot,
  ChatImage,
  FlowCommand,
  AgentPermission,
  LocalTempTicketRecord,
  ProjectRecord,
  RoleBotRecord,
  SessionMessageRecord,
  SessionSurfaceMode,
  SessionToolEvent,
  TeamTicketRecord,
  TerminalSessionRecord,
  WorktreeRecord,
} from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { changeQueue, nextPrompt, type QueueOperation } from "../db/promptQueue.js";
import type { PtySessionManager } from "../pty/ptyManager.js";
import { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import { quoteArg } from "../adapters/agentLaunch.js";
import type { InteractiveCliLaunchSpec } from "../adapters/types.js";
import { TranscriptResolver } from "./transcriptResolver.js";
import { validateImages } from "./chatImages.js";

function validModel(value: string | undefined) {
  const model = value?.trim();
  if (model && (model.length > 256 || /^-|[\x00-\x1f]/.test(model))) throw new Error("无效的模型名称");
  return model || undefined;
}

function buildSessionSystemPrompt(params: {
  session: AgentSessionRecord;
  wt: WorktreeRecord;
  project?: ProjectRecord;
  bot?: RoleBotRecord;
  linkedTicket?: TeamTicketRecord;
  linkedTemp?: LocalTempTicketRecord;
  snapshot: AppStateSnapshot;
}): string | undefined {
  const { session, wt, project, bot, linkedTicket, linkedTemp, snapshot } = params;
  const hasFlowContext = Boolean(
    project?.isGitRepo || project?.memoryRules?.length || linkedTicket || linkedTemp
  );
  if (!hasFlowContext) {
    return bot ? [bot.systemPrompt, ...bot.memoryRules].join("\n") : undefined;
  }

  const chatAgents = snapshot.installedAgents.filter(a => canLaunch(a, "chat") && a.providerId !== "mock");
  const catalogList = chatAgents.length ? chatAgents : snapshot.installedAgents.filter(a => a.installed && a.supportsStructuredChat);

  const isAcpContinuation = Boolean(session.providerSessionId && AGENT_CATALOG[session.providerId]?.acp);
  if (isAcpContinuation) {
    if (linkedTicket) {
      const checked = linkedTicket.acceptance.filter(i => i.checked).length;
      return [
        "[Flow 当前状态提示]",
        `当前正式单：${linkedTicket.id}（${linkedTicket.priority} · ${linkedTicket.status}）${linkedTicket.title}`,
        `验收进度：${checked}/${linkedTicket.acceptance.length} 项${linkedTicket.verifyCommand ? ` · 验收命令：${linkedTicket.verifyCommand}` : ""}。请围绕本单范围实现与自检；发现单外问题请提示新建本地临时单；完成后提醒用户提交验收。`,
      ].join("\n");
    }
    if (linkedTemp) {
      return [
        "[Flow 当前状态提示]",
        `当前本地临时单：${linkedTemp.id}（${linkedTemp.status}）${linkedTemp.title}。聚焦最小本地修复或临时绕过，必要时提示关联派发团队正式单。`,
      ].join("\n");
    }
    const quickProviders = catalogList.map(a =>
      `${a.providerId}${a.defaultModel ? `(${a.defaultModel})` : ""}`
    ).join("、");
    return [
      "[Flow 当前状态提示]",
      `当前位于「${project?.name ?? wt.name}」工作区 ${wt.name}（分支 ${wt.branch}${wt.isMainCheckout ? " · 主工作区" : ""}），未绑定执行单子（软约束：除非用户明确说“不用开单/直接在这里修改”，默认先对齐方案并输出拆单提案，不直接修改业务代码）。`,
      `如需拆单或将子单指派给其他模型（可用：${quickProviders || "默认智能体"}），请勿因当前 CLI 无对应内置 subagent 报错，直接在回复末尾输出 \`\`\`flow-tickets JSON 代码块（当用户要求 Codex 开启 speed / fast 极速模式时在 agentSpec 中加上 "fast":true），严格使用如下单行模板键名：`,
      `{"epicTitle":"...","epicSummary":"...","tickets":[{"tempKey":"T1","title":"...","priority":"P1","agentSpec":{"providerId":"codex","model":"gpt-6.3-astra","effort":"ultra","fast":true},"useCase":"1-2句","dependsOn":[],"acceptance":["..."]}]}`,
    ].join("\n");
  }

  const sections: string[] = [];
  const botRuleSet = new Set<string>();
  if (bot) {
    for (const r of bot.memoryRules) botRuleSet.add(r.trim());
    sections.push([bot.systemPrompt, ...bot.memoryRules].filter(Boolean).join("\n"));
  }

  const projectRules = (project?.memoryRules ?? []).map(r => r.trim()).filter(r => r && !botRuleSet.has(r));
  if (projectRules.length && project) {
    sections.push(
      `[项目共享记忆规则 · ${project.name}]\n` +
      projectRules.map(r => `- ${r}`).join("\n")
    );
  }

  if (linkedTicket) {
    sections.push([
      "[Flow 单子执行上下文]",
      `当前会话已绑定正式单：${linkedTicket.id}（优先级 ${linkedTicket.priority} · 状态 ${linkedTicket.status}）`,
      `标题：${linkedTicket.title}`,
      `用例：${linkedTicket.useCase}`,
      linkedTicket.targetPaths?.length ? `涉及路径：${linkedTicket.targetPaths.join("、")}` : "",
      "验收清单：",
      ...linkedTicket.acceptance.map(i => `- [${i.checked ? "x" : " "}] ${i.text}`),
      linkedTicket.verifyCommand ? `验收命令：${linkedTicket.verifyCommand}` : "",
      linkedTicket.uiVerify?.baselineNote ? `面板对比重点：${linkedTicket.uiVerify.baselineNote}` : "",
      "工作要求：请严格围绕本单范围实现与自检；若发现单外阻塞 Bug，请提示用户新建「本地临时单（待流转）」并行处理；完成后提醒用户点击「提交验收 / 面板对比验收」。",
    ].filter(Boolean).join("\n"));
  } else if (linkedTemp) {
    sections.push([
      "[Flow 本地临时单上下文]",
      `当前会话已绑定本地临时单：${linkedTemp.id} · ${linkedTemp.title}（状态：${linkedTemp.status}）`,
      `说明：${linkedTemp.summary}`,
      "工作要求：聚焦最小本地修复或绕过，不阻塞主线开发；必要时提醒用户在单子看板将此临时单关联派发为团队正式单。",
    ].join("\n"));
  } else {
    const agentCatalogLines = catalogList.map(a => {
      const models = a.models?.length
        ? a.models.slice(0, 8).map(m =>
            `${m.id}${m.efforts.length ? ` [efforts: ${m.efforts.join(",")}]` : ""}${m.supportsFast ? ' [supports fast/speed mode: "fast":true]' : ""}`
          ).join(", ")
        : (a.defaultModel ? `${a.defaultModel}${a.defaultEffort ? ` [default effort: ${a.defaultEffort}]` : ""}` : "使用 CLI 默认模型");
      return `- ${a.providerId} (${a.displayName}): ${models}`;
    });
    if (snapshot.roleBots.length) {
      agentCatalogLines.push(
        `- 可用角色 Bot: ${snapshot.roleBots.slice(0, 8).map(b =>
          `${b.name} (botId: "${b.id}", providerId: "${b.providerId}"${b.model ? `, model: "${b.model}"` : ""})`
        ).join("；")}`
      );
    }
    if (snapshot.teamHub.members.length) {
      agentCatalogLines.push(`- 团队成员 (assignee): ${snapshot.teamHub.members.map(m => m.name).join("、")}`);
    } else if (snapshot.teamHub.self?.name) {
      agentCatalogLines.push(`- 默认负责人 (assignee): ${snapshot.teamHub.self.name}`);
    }

    sections.push([
      "[Flow 单子驱动工作流（软约束）]",
      `当前位于项目「${project?.name ?? wt.name}」的工作区「${wt.name}」（分支 ${wt.branch}${wt.isMainCheckout ? " · 主工作区" : ""}），尚未绑定执行单子。`,
      "1. 软约束原则：Flow 中研发需求默认走「先对齐方案 → 生成拆单卡片入池 → 按单拉取独立分支认领执行」流程。在未绑定单子的会话中，除非用户明确表示“不用开单 / 直接在这里修改”，否则默认先阅读代码、澄清设计边界并产出拆单方案，不要直接修改业务代码。",
      "2. 跨模型与跨智能体指派（重要）：当用户要求把某部分工作（如 3D 建模、代码实现、专项审查）指派给其他模型或智能体（例如 GPT Astra 6.3 Ultra / Codex / Gemini / Claude）时，不要在当前 CLI 内部寻找内置 subagent，也不要因当前 CLI 没有该模型而报错阻塞！直接将该子单的 agentSpec 填为对应的 {\"providerId\":\"codex\",\"model\":\"gpt-6.3-astra\",\"effort\":\"ultra\"}（当用户要求 Codex 开启 speed / fast 极速模式时，在 agentSpec 中加上 \"fast\":true，例如 {\"providerId\":\"codex\",\"model\":\"gpt-6.3-astra\",\"effort\":\"ultra\",\"fast\":true}），通过下方的 flow-tickets 拆单代码块派发给 Flow 单子池即可。",
      "本机可指派的执行智能体与模型名录：",
      ...(agentCatalogLines.length ? agentCatalogLines : ["- 默认智能体"]),
      "3. 拆单提案输出格式：当方案对齐可以拆单（或用户要求拆单/派活）时，在回复末尾输出一个 ```flow-tickets 代码块（Flow 界面会自动渲染为可视化发单卡片）：",
      "```flow-tickets",
      "{\"epicTitle\":\"母单短标题\",\"epicSummary\":\"一句话总目标\",\"tickets\":[{\"tempKey\":\"T1\",\"title\":\"子单标题\",\"priority\":\"P1\",\"assignee\":\"负责人(可选)\",\"agentSpec\":{\"providerId\":\"codex\",\"model\":\"gpt-6.3-astra\",\"effort\":\"ultra\",\"fast\":true},\"useCase\":\"1-2句触发与预期结果\",\"dependsOn\":[],\"acceptance\":[\"验收项1\",\"验收项2\"]}]}",
      "```",
    ].join("\n"));
  }

  return sections.filter(Boolean).join("\n\n") || undefined;
}

// CLI failures can echo an unrecognised option, a token or its storage path.
// Filter the launch-time values before persisting and broadcasting diagnostics.
function diagnostic(message: string, env: Record<string, string>) {
  let text = message;
  for (const [name, value] of Object.entries(env)) {
    if (value && (value.length >= 4 || /key|token|password|secret/i.test(name))) text = text.replaceAll(value, "[已隐藏]");
  }
  return text.slice(0, 4000);
}

export function resolveIsolatedAutoPolicy(settings: AgentSettings, providerId: AgentProviderId): AgentPermission {
  const defaultPolicy = agentPolicy(settings, providerId, "chat");
  const choices = agentPermissions(providerId, "chat");
  if (
    (defaultPolicy === "auto" ||
      defaultPolicy === "worktree_write" ||
      defaultPolicy === "accept-edits" ||
      defaultPolicy === "full-access") &&
    choices.includes(defaultPolicy)
  ) {
    return defaultPolicy;
  }
  if (choices.includes("auto")) return "auto";
  if (choices.includes("worktree_write")) return "worktree_write";
  if (choices.includes("accept-edits")) return "accept-edits";
  if (choices.includes(defaultPolicy)) return defaultPolicy;
  return choices.find(p => p !== "full-access") ?? defaultPolicy;
}

export interface SessionServiceEvents {
  onStreamEvent: (sessionId: string, messageId: string, event: AgentStreamEvent) => void;
  onMessagesUpdated: (sessionId: string, messages: SessionMessageRecord[]) => void;
  onWorktreeMayHaveChanged: (worktreeId: string) => void;
}

export class AgentSessionService {
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly turnPromises = new Map<string, Promise<void>>();
  private readonly pending = new Set<Promise<void>>();
  private stopping = false;
  private readonly transcriptResolver: TranscriptResolver;

  constructor(
    private readonly store: FlowSqliteStore,
    private readonly ptys: PtySessionManager,
    private readonly adapters: AgentAdapterRegistry,
    dataDir: string,
    private readonly events: SessionServiceEvents
  ) {
    this.transcriptResolver = new TranscriptResolver(dataDir);
  }

  private async prepareTerminal(providerId: AgentProviderId, launch: InteractiveCliLaunchSpec, worktreeId: string) {
    const settings = this.adapters.settings;
    const defaults = settings.settings;
    const program = launch.executable;
    if (providerId !== "codex" || !program || !defaults.codexTerminalIsolation || program.args.includes("--no-daemon")) return;
    const supported = await settings.canIsolateCodex(program.file);
    if (settings.settings !== defaults || this.stopping || !this.store.getWorktree(worktreeId)) {
      throw new Error("工作区或智能体设置已变更，请重新打开终端");
    }
    if (!supported) {
      if (defaults.codexSharedServerWarning) return "未检测到 --no-daemon 支持。此终端可能使用 Codex 共享服务。";
      return;
    }
    program.args.unshift("--no-daemon");
    launch.command = [program.file, ...program.args].map(quoteArg).join(" ");
  }

  async createSession(params: {
    worktreeId: string;
    providerId: AgentProviderId;
    title?: string;
    model?: string;
    effort?: string;
    fast?: boolean;
    botId?: string;
    policy?: AgentPermission;
    confirmFullAccess?: boolean;
    surface?: SessionSurfaceMode;
  }): Promise<{ session: AgentSessionRecord; terminal?: TerminalSessionRecord }> {
    const wt = this.store.getWorktree(params.worktreeId);
    if (!wt) {
      throw new Error(`Worktree not found: ${params.worktreeId}`);
    }

    const bot = params.botId ? this.store.getRoleBot(params.botId) : undefined;
    if (params.botId && !bot) throw new Error("这个 Bot 已被移除");
    const settings = this.adapters.settings;
    const agent = settings.getAgent(params.providerId);
    const defaults = settings.settings.profiles[params.providerId];
    const model = validModel(params.model === undefined ? bot?.model ?? defaults?.model : params.model);
    const effort = supportsEffort(params.providerId) ? (params.effort ?? defaults?.effort)?.trim() || undefined : undefined;
    if (effort && !/^[\w-]{1,48}$/.test(effort)) throw new Error("无效的推理强度");
    const fast = params.providerId === "codex"
      ? (params.fast ?? (agent.defaultFast ? true : undefined))
      : undefined;
    const now = new Date().toISOString();
    const surface = params.surface ?? (bot ? "chat" : agentSurface(settings.settings, agent));
    if (!["cli", "chat"].includes(surface)) throw new Error("无效的会话类型");
    const defaultPolicy = agentPolicy(settings.settings, params.providerId, surface);
    const policy = params.policy ?? bot?.policy ?? defaultPolicy;
    if (policy === "full-access" && defaultPolicy !== policy && params.confirmFullAccess !== true)
      throw new Error("完全访问需要单独确认");
    settings.assertAvailable(params.providerId, surface, policy, surface === "cli");
    const adapter = this.adapters.get(params.providerId);
    const sessionId = randomUUID();
    const initialProviderSessionId =
      params.providerId === "mock" ? `mock-${randomUUID().slice(0, 12)}` : undefined;

    let terminal: TerminalSessionRecord | undefined;
    let cliStartedAt: string | undefined;

    if (surface === "cli") {
      const launch = adapter.buildInteractiveCliCommand({
        providerSessionId: initialProviderSessionId,
        model,
        effort,
        ...(fast !== undefined ? { fast } : {}),
        policy,
        cwd: wt.path,
      });
      const launchWarning = await this.prepareTerminal(params.providerId, launch, wt.id);
      if (this.stopping || !this.store.getWorktree(wt.id)) throw new Error("工作区已关闭");
      cliStartedAt = new Date().toISOString();
      terminal = this.ptys.createSession({
        worktreeId: wt.id,
        cwd: wt.path,
        title: `${params.providerId.toUpperCase()} CLI`,
        command: launch.command,
        executable: launch.executable,
        launchWarning,
        linkedAgentSessionId: sessionId,
      });
    }

    const session: AgentSessionRecord = {
      id: sessionId,
      projectId: wt.projectId,
      worktreeId: wt.id,
      title: params.title?.trim() || `${params.providerId} · ${wt.name}`,
      providerId: params.providerId,
      model,
      effort,
      ...(fast !== undefined ? { fast } : {}),
      botId: bot?.id,
      surface,
      policy,
      providerSessionId: initialProviderSessionId,
      activeTerminalId: terminal?.id,
      cliStartedAt,
      status: "idle",
      createdAt: now,
      updatedAt: now,
    };

    this.store.insertAgentSession(session);
    return { session, terminal };
  }

  updateSession(params: Extract<FlowCommand, { type: "session.update" }>): AgentSessionRecord {
    const current = this.store.getAgentSession(params.sessionId);
    if (!current) throw new Error("找不到这个会话");
    const patch: Partial<AgentSessionRecord> = {};
    if (params.model !== undefined || params.policy !== undefined || params.effort !== undefined || params.fast !== undefined) {
      if (current.surface === "cli" || this.activeControllers.has(current.id)) {
        throw new Error("请先结束当前回合并切回聊天，再修改模型或权限");
      }
      if (params.model !== undefined) patch.model = validModel(params.model);
      if (params.effort !== undefined && supportsEffort(current.providerId)) {
        patch.effort = params.effort.trim() || undefined;
        if (patch.effort && !/^[\w-]{1,48}$/.test(patch.effort)) throw new Error("无效的推理强度");
      }
      if (params.fast !== undefined && current.providerId === "codex") {
        patch.fast = Boolean(params.fast);
      }
      if (params.policy !== undefined) {
        if (params.policy === "full-access" && current.policy !== params.policy && params.confirmFullAccess !== true)
          throw new Error("完全访问需要单独确认");
        this.adapters.settings.assertAvailable(current.providerId, current.surface, params.policy, false);
        patch.policy = params.policy;
      }
    }
    if (params.title?.trim()) patch.title = params.title.trim();
    return this.store.updateAgentSession(current.id, patch, "session.settings.updated");
  }

  listMessages(sessionId: string): SessionMessageRecord[] {
    return this.store.listSessionMessages(sessionId);
  }

  async manageQueue(sessionId: string, operation: QueueOperation) {
    const session = this.store.getAgentSession(sessionId);
    if (this.stopping || !session || session.surface !== "chat") throw new Error("请先打开对应的聊天。");
    const running = this.activeControllers.get(sessionId);
    if (operation.action === "add") {
      const images = operation.images ?? [];
      validateImages(images);
      if (images.length && !supportsImages(session.providerId, this.adapters.settings.getAgent(session.providerId)))
        throw new Error("当前智能体不支持图片附件。");
      if (!operation.prompt.trim() && !images.length) throw new Error("消息不能为空。");
    }
    if (operation.action === "resume" && running?.signal.aborted) throw new Error("正在停止，请稍后重试。");
    const result = changeQueue(this.store, sessionId, operation, !!running && !running.signal.aborted);
    if (operation.action === "resume" && !running) await this.startNext(sessionId);
    return result;
  }

  private async startNext(sessionId: string) {
    if (this.stopping || this.activeControllers.has(sessionId)) return;
    try {
      const item = nextPrompt(this.store.db, sessionId);
      if (item) await this.sendMessage(sessionId, item.prompt, item.images, item.id);
    } catch (error) {
      changeQueue(this.store, sessionId, { action: "pause" }, false);
      throw error;
    }
  }

  async sendMessage(
    sessionId: string,
    prompt: string,
    images: ChatImage[] = [],
    queuedId?: string
  ): Promise<{ userMessage: SessionMessageRecord; assistantMessage: SessionMessageRecord }> {
    const session = this.store.getAgentSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (this.stopping) throw new Error("服务正在退出。");
    if (queuedId && session.surface !== "chat") throw new Error("请先切回聊天。");
    if (this.activeControllers.has(sessionId)) {
      throw new Error("A turn is already running in this session. Wait or abort it first.");
    }
    validateImages(images);
    const agent = this.adapters.settings.assertAvailable(session.providerId, "chat", session.policy);
    if (images.length && !supportsImages(session.providerId, agent)) throw new Error("当前智能体不支持图片附件。");
    if (!prompt.trim() && images.length) prompt = "请查看附图。";
    if (!prompt.trim()) throw new Error("消息不能为空");
    if (session.surface === "cli") {
      // Automatically adopt CLI transcript and switch to chat before executing structured turn
      const switched = await this.switchSurface(sessionId, "chat");
      if (switched.preservedTerminal) throw new Error("未找到可续接的会话，终端已保留。请新建聊天后发送。");
    }

    const currentSession = this.store.getAgentSession(sessionId)!;
    const bot = currentSession.botId ? this.store.getRoleBot(currentSession.botId) : undefined;
    if (currentSession.botId && !bot) throw new Error("这个 Bot 已被移除，请新建聊天");
    if (this.activeControllers.has(sessionId)) throw new Error("请等待本轮结束。");
    const wt = this.store.getWorktree(currentSession.worktreeId);
    if (!wt) {
      throw new Error(`Worktree not found: ${currentSession.worktreeId}`);
    }

    const now = new Date().toISOString();
    const userMessage: SessionMessageRecord = {
      id: randomUUID(),
      sessionId,
      role: "user",
      source: "chat",
      content: prompt,
      imageCount: images.length || undefined,
      toolEvents: [],
      status: "completed",
      createdAt: now,
    };

    const assistantMessage: SessionMessageRecord = {
      id: randomUUID(),
      sessionId,
      role: "assistant",
      source: "chat",
      content: "",
      thinking: "",
      toolEvents: [],
      status: "streaming",
      createdAt: new Date(Date.now() + 1).toISOString(),
    };

    this.store.insertSessionMessage(userMessage, images, queuedId);
    this.store.insertSessionMessage(assistantMessage);
    this.store.updateAgentSession(sessionId, { status: "running", lastError: undefined });
    this.events.onMessagesUpdated(sessionId, this.store.listSessionMessages(sessionId));

    const controller = new AbortController();
    this.activeControllers.set(sessionId, controller);

    const adapter = this.adapters.get(currentSession.providerId);
    let accText = "";
    let accThinking = "";
    const toolMap = new Map<string, SessionToolEvent>();
    const finishTools = (status: "done" | "error") => Array.from(toolMap.values(), tool =>
      tool.status === "running" ? { ...tool, status } : tool);

    const launchEnv = this.adapters.settings.getEnv(currentSession.providerId);
    const snapshot = this.store.getSnapshot();
    const project = this.store.getProject(currentSession.projectId);
    const linkedTicket =
      snapshot.teamTickets.find(
        t => t.projectId === currentSession.projectId && t.sessionId === currentSession.id
      ) ??
      (!wt.isMainCheckout
        ? snapshot.teamTickets.find(
            t => t.projectId === currentSession.projectId && t.worktreeId === wt.id && t.status === "in_progress"
          ) ??
          snapshot.teamTickets.find(
            t => t.projectId === currentSession.projectId && t.worktreeId === wt.id
          )
        : undefined);
    const linkedTemp =
      snapshot.localTempTickets.find(
        t => t.projectId === currentSession.projectId && t.sessionId === currentSession.id
      ) ??
      (!wt.isMainCheckout
        ? snapshot.localTempTickets.find(
            t => t.projectId === currentSession.projectId && t.worktreeId === wt.id
          )
        : undefined);
    const systemPrompt = buildSessionSystemPrompt({
      session: currentSession,
      wt,
      project,
      bot,
      linkedTicket,
      linkedTemp,
      snapshot,
    });
    // Execute turn asynchronously so HTTP returns immediately while WS streams live deltas
    const done = adapter
      .runTurn(
        {
          sessionId,
          providerId: currentSession.providerId,
          model: currentSession.model,
          effort: currentSession.effort,
          ...(currentSession.fast !== undefined ? { fast: currentSession.fast } : {}),
          systemPrompt,
          interactiveChat: !bot,
          cwd: wt.path,
          prompt,
          images,
          policy: currentSession.policy,
          providerSessionId: currentSession.providerSessionId,
        },
        (ev) => {
          if (controller.signal.aborted) return;
          if (ev.type === "session_init") {
            this.store.updateAgentSession(sessionId, {
              providerSessionId: ev.providerSessionId,
              transcriptPath: ev.transcriptPath ?? currentSession.transcriptPath,
            });
          } else if (ev.type === "turn_error") {
            ev.message = diagnostic(ev.message, launchEnv);
          } else if (ev.type === "text_delta") {
            accText += ev.text;
          } else if (ev.type === "thinking_delta") {
            accThinking += ev.text;
          } else if (ev.type === "tool_activity") {
            const prior = toolMap.get(ev.tool.id);
            if (prior) {
              const generic = ev.tool.name === "tool" || ["completed", "command_execution", "file_change"].includes(ev.tool.summary);
              ev.tool = {
                ...ev.tool, files: ev.tool.files ?? prior.files,
                name: ev.tool.name === "tool" ? prior.name : ev.tool.name,
                summary: generic ? prior.summary : ev.tool.summary,
              };
            }
            toolMap.set(ev.tool.id, ev.tool);
          }
          this.events.onStreamEvent(sessionId, assistantMessage.id, ev);
        },
        controller.signal
      )
      .then((res) => {
        if (controller.signal.aborted) throw new Error("回合已停止");
        this.store.updateSessionMessage(assistantMessage.id, {
          content: res.outputText || accText,
          thinking: res.thinkingText || accThinking || undefined,
          toolEvents: finishTools("done"),
          status: "completed",
        });

        // Resolve transcript path immediately after first real turn if not set
        const resolvedTranscript =
          res.transcriptPath ||
          this.transcriptResolver.resolveAndParse({
            providerId: currentSession.providerId,
            cwd: wt.path,
            providerSessionId: res.providerSessionId ?? currentSession.providerSessionId,
            env: launchEnv,
          })?.transcriptPath;

        this.store.updateAgentSession(
          sessionId,
          {
            providerSessionId: res.providerSessionId ?? currentSession.providerSessionId,
            transcriptPath: resolvedTranscript ?? currentSession.transcriptPath,
            lastTurnCompletedAt: new Date().toISOString(),
            status: "idle",
            lastError: undefined,
          },
          "session.turn.completed"
        );
        this.events.onMessagesUpdated(sessionId, this.store.listSessionMessages(sessionId));
        if (currentSession.policy !== "plan_readonly") {
          this.events.onWorktreeMayHaveChanged(wt.id);
        }
      })
      .catch((err) => {
        const isAborted = controller.signal.aborted;
        changeQueue(this.store, sessionId, { action: "pause" }, false);
        const errMsg = diagnostic(err instanceof Error ? err.message : String(err), launchEnv);
        this.store.updateSessionMessage(assistantMessage.id, {
          content: isAborted ? accText : [accText, "请求失败 · " + errMsg].filter(Boolean).join("\n\n"),
          thinking: accThinking || undefined,
          toolEvents: finishTools("error"),
          status: isAborted ? "aborted" : "error",
        });
        this.store.updateAgentSession(
          sessionId,
          {
            status: isAborted ? "idle" : "error",
            lastError: isAborted ? undefined : errMsg,
            lastTurnCompletedAt: undefined,
          },
          isAborted ? "session.turn.aborted" : "session.turn.failed"
        );
        this.events.onStreamEvent(sessionId, assistantMessage.id, {
          type: "turn_error",
          message: errMsg,
        });
        this.events.onMessagesUpdated(sessionId, this.store.listSessionMessages(sessionId));
      })
      .finally(() => {
        if (this.activeControllers.get(sessionId) === controller) {
          this.activeControllers.delete(sessionId);
        }
        if (this.turnPromises.get(sessionId) === done) {
          this.turnPromises.delete(sessionId);
        }
        this.pending.delete(done);
        if (!this.stopping && !controller.signal.aborted) {
          void this.startNext(sessionId).catch(error => {
            this.store.updateAgentSession(sessionId, { status: "error", lastError: String(error) }, "session.queue.paused");
          });
        }
      });
    this.turnPromises.set(sessionId, done);
    this.pending.add(done);

    return { userMessage, assistantMessage };
  }

  isTurnRunning(sessionId: string): boolean {
    return this.activeControllers.has(sessionId) || this.turnPromises.has(sessionId);
  }

  async waitForTurnIdle(sessionId: string, signal?: AbortSignal): Promise<AgentSessionRecord | undefined> {
    const running = this.turnPromises.get(sessionId);
    if (!running || signal?.aborted) {
      return this.store.getAgentSession(sessionId);
    }
    if (!signal) {
      await running;
      return this.store.getAgentSession(sessionId);
    }
    await new Promise<void>(resolve => {
      const onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
      void running.finally(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
    return this.store.getAgentSession(sessionId);
  }

  abortTurn(sessionId: string): boolean {
    const controller = this.activeControllers.get(sessionId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  /**
   * Orca Seamless Chat <-> CLI Switch:
   * - Chat -> CLI: spawns/attaches PTY terminal in the same worktree executing `--resume <providerSessionId>`
   * - CLI -> Chat: reads local CLI JSONL/JSON transcript, adopts new turns idempotently, retires CLI PTY lock
   */
  async switchSurface(
    sessionId: string,
    targetSurface: SessionSurfaceMode
  ): Promise<{
    session: AgentSessionRecord;
    terminal?: TerminalSessionRecord;
    importedCount: number;
    resumeCommand?: string;
    preservedTerminal?: boolean;
  }> {
    const session = this.store.getAgentSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const wt = this.store.getWorktree(session.worktreeId);
    if (!wt) {
      throw new Error(`Worktree not found: ${session.worktreeId}`);
    }

    if (targetSurface !== "cli" && targetSurface !== "chat") throw new Error("无效的会话类型");
    this.adapters.settings.assertAvailable(session.providerId, targetSurface, session.policy);
    if (targetSurface === "cli") {
      if (this.activeControllers.has(sessionId)) {
        throw new Error(
          "Cannot switch to CLI while a structured Chat turn is actively writing. Wait or click Stop first."
        );
      }

      // Reuse already-running linked PTY if present
      const existingTerminal = session.activeTerminalId
        ? this.ptys
            .listSessions()
            .find((t) => t.id === session.activeTerminalId && t.status === "running")
        : undefined;

      const adapter = this.adapters.get(session.providerId);
      const launch = adapter.buildInteractiveCliCommand({
        providerSessionId: session.providerSessionId,
        model: session.model,
        effort: session.effort,
        ...(session.fast !== undefined ? { fast: session.fast } : {}),
        policy: session.policy,
        cwd: wt.path,
      });

      const launchWarning = existingTerminal ? undefined : await this.prepareTerminal(session.providerId, launch, wt.id);
      const current = this.store.getAgentSession(sessionId);
      if (this.stopping || this.activeControllers.has(sessionId) || !current || current.updatedAt !== session.updatedAt ||
          current.surface !== session.surface || current.activeTerminalId !== session.activeTerminalId) {
        throw new Error("会话状态已变更，请稍后重试");
      }
      const terminal =
        existingTerminal ??
        this.ptys.createSession({
          worktreeId: wt.id,
          cwd: wt.path,
          title: `${session.providerId.toUpperCase()} CLI · ${session.providerSessionId ? session.providerSessionId.slice(0, 8) : "live"}`,
          command: launch.command,
          executable: launch.executable,
          launchWarning,
          linkedAgentSessionId: session.id,
        });

      const updated = this.store.updateAgentSession(
        sessionId,
        {
          surface: "cli",
          activeTerminalId: terminal.id,
          cliStartedAt: new Date().toISOString(),
        },
        "session.surface.switched"
      );

      return {
        session: updated,
        terminal,
        importedCount: 0,
        resumeCommand: launch.command,
      };
    }

    // Target surface: "chat" -> adopt transcript turns from CLI first, then retire interactive PTY
    const syncRes = this.syncTranscriptFromDisk(sessionId);
    if (session.surface === "cli" && !syncRes.session.providerSessionId) {
      // Don't kill a terminal if the provider hasn't written its conversation
      // yet, or if two concurrent native sessions share the same directory.
      return { session, importedCount: 0, preservedTerminal: true };
    }

    if (session.activeTerminalId) {
      this.ptys.closeSession(session.activeTerminalId);
    }

    const updated = this.store.updateAgentSession(
      sessionId,
      {
        surface: "chat",
        activeTerminalId: undefined,
        providerSessionId: syncRes.session.providerSessionId,
        transcriptPath: syncRes.session.transcriptPath,
      },
      "session.surface.switched"
    );

    if (session.policy !== "plan_readonly") {
      this.events.onWorktreeMayHaveChanged(wt.id);
    }

    return {
      session: updated,
      importedCount: syncRes.importedCount,
    };
  }

  syncTranscriptFromDisk(sessionId: string): {
    session: AgentSessionRecord;
    importedCount: number;
    messages: SessionMessageRecord[];
  } {
    const session = this.store.getAgentSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const wt = this.store.getWorktree(session.worktreeId);
    if (!wt) {
      throw new Error(`Worktree not found: ${session.worktreeId}`);
    }

    const resolved = this.transcriptResolver.resolveAndParse({
      providerId: session.providerId,
      cwd: wt.path,
      providerSessionId: session.providerSessionId,
      knownTranscriptPath: session.transcriptPath,
      cliStartedAt: session.cliStartedAt,
      env: this.adapters.settings.getEnv(session.providerId),
    });

    let importedCount = 0;
    let updatedSession = session;

    if (resolved) {
      const existingMessages = this.store.listSessionMessages(sessionId);
      // Native transcripts include the earlier structured turns as well. Match
      // each local copy once, then use the provider's identity for later turns.
      // A second "继续" is a separate user action even though the text repeats.
      const external = new Set(existingMessages.flatMap(m => m.externalId ? [m.externalId] : []));
      const tools = new Set(existingMessages.flatMap(m => m.toolEvents.map(tool => tool.id)));
      const local = new Map<string, number>();
      for (const m of existingMessages) {
        if (m.source !== "chat" || !m.content.trim()) continue;
        const key = m.role + "::" + m.content.trim();
        local.set(key, (local.get(key) ?? 0) + 1);
      }
      const bot = session.botId ? this.store.getRoleBot(session.botId) : undefined;
      const context = bot && [bot.systemPrompt, ...bot.memoryRules].join("\n");

      for (const turn of resolved.turns) {
        if (external.has(turn.externalId)) continue;
        external.add(turn.externalId);
        // Claude and Gemini can write one assistant record for a tool and
        // another for its reply. Structured chat already owns these tool IDs.
        if (!turn.content.trim() && turn.toolEvents.length && turn.toolEvents.every(t => tools.has(t.id))) continue;
        let content = turn.content.trim();
        if (turn.role === "user") {
          if (session.providerId === "codex") {
            content = content.replace(/^\[System Instructions\]\n[\s\S]*?\n\n\[User Request\]\n/, "");
          } else if (bot && session.providerId === "gemini" && context && content.startsWith(context + "\n\n")) {
            content = content.slice(context.length + 2);
          }
        }
        const key = turn.role + "::" + content;
        const count = local.get(key) ?? 0;
        if (count) {
          local.set(key, count - 1);
          continue;
        }

        this.store.insertSessionMessage({
          id: randomUUID(),
          sessionId,
          role: turn.role,
          source: "cli_imported",
          externalId: turn.externalId,
          content,
          thinking: turn.thinking,
          toolEvents: turn.toolEvents,
          status: "completed",
          createdAt: turn.timestamp,
        });
        importedCount += 1;
      }

      if (
        resolved.providerSessionId !== session.providerSessionId ||
        resolved.transcriptPath !== session.transcriptPath ||
        importedCount > 0
      ) {
        updatedSession = this.store.updateAgentSession(
          sessionId,
          {
            providerSessionId: resolved.providerSessionId,
            transcriptPath: resolved.transcriptPath,
          },
          importedCount > 0 ? "session.transcript.adopted" : undefined
        );
      }
    }

    const messages = this.store.listSessionMessages(sessionId);
    if (importedCount > 0) {
      this.events.onMessagesUpdated(sessionId, messages);
    }
    return { session: updatedSession, importedCount, messages };
  }

  deleteSession(sessionId: string): void {
    if (this.activeControllers.has(sessionId)) throw new Error("请先停止运行，再删除会话");
    const session = this.store.getAgentSession(sessionId);
    if (session?.activeTerminalId) {
      this.ptys.closeSession(session.activeTerminalId);
    }
    this.store.deleteAgentSession(sessionId);
  }

  async disposeAll(): Promise<void> {
    this.stopping = true;
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    await Promise.allSettled([...this.pending]);
    this.activeControllers.clear();
  }
}
