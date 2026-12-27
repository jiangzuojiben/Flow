import { randomUUID } from "node:crypto";
import { agentPolicy, agentSurface, supportsEffort } from "@flow/shared";
import type {
  AgentProviderId,
  AgentSessionRecord,
  AgentStreamEvent,
  ChatImage,
  FlowCommand,
  AgentPermission,
  SessionMessageRecord,
  SessionSurfaceMode,
  SessionToolEvent,
  TerminalSessionRecord,
} from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { allowSelected, changeQueue, hasReceipt, nextPrompt, type QueueOperation, type Selection } from "../db/promptQueue.js";
import type { PtySessionManager } from "../pty/ptyManager.js";
import { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import { quoteArg } from "../adapters/agentLaunch.js";
import type { InteractiveCliLaunchSpec } from "../adapters/types.js";
import { TranscriptResolver } from "./transcriptResolver.js";
import {
  liveTurn, prepareImmediate, steerPrompt, userInput, validatePrompt, type ImmediateOperation, type RunningTurn,
} from "./followUp.js";

function validModel(value: string | undefined) {
  const model = value?.trim();
  if (model && (model.length > 256 || /^-|[\x00-\x1f]/.test(model))) throw new Error("无效的模型名称");
  return model || undefined;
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

export interface SessionServiceEvents {
  onTurnChanged: () => void;
  onStreamEvent: (sessionId: string, messageId: string, event: AgentStreamEvent) => void;
  onMessagesUpdated: (sessionId: string, messages: SessionMessageRecord[]) => void;
  onWorktreeMayHaveChanged: (worktreeId: string) => void;
}

export class AgentSessionService {
  private readonly activeTurns = new Map<string, RunningTurn>();
  private readonly pending = new Set<Promise<unknown>>();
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
    store.setLiveTurnProvider(id => liveTurn(adapters, id, this.activeTurns.get(id)));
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
    if (params.model !== undefined || params.policy !== undefined || params.effort !== undefined) {
      if (current.surface === "cli" || this.activeTurns.has(current.id)) {
        throw new Error("请先结束当前回合并切回聊天，再修改模型或权限");
      }
      if (params.model !== undefined) patch.model = validModel(params.model);
      if (params.effort !== undefined && supportsEffort(current.providerId)) {
        patch.effort = params.effort.trim() || undefined;
        if (patch.effort && !/^[\w-]{1,48}$/.test(patch.effort)) throw new Error("无效的推理强度");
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
    if (this.stopping || !session || session.surface !== "chat" || session.activeTerminalId) throw new Error("请先打开对应的聊天。");
    const running = this.activeTurns.get(sessionId);
    if (operation.action === "add") {
      if (operation.requestId !== undefined && hasReceipt(this.store.db, sessionId, operation.requestId)) return { duplicate: true };
      validatePrompt(this.adapters, session, operation.prompt, operation.images ?? []);
    }
    if (running?.sendingId && operation.action !== "pause" && operation.action !== "add")
      throw new Error("正在发送待发消息，请稍后重试。");
    if (operation.action === "sendNow" || operation.action === "add" && operation.sendNow !== undefined) {
      const delivery = this.sendNow(session, operation, running);
      this.pending.add(delivery);
      try { return await delivery; } finally { this.pending.delete(delivery); }
    }
    if (operation.action === "resume" && running?.controller.signal.aborted) throw new Error("正在停止，请稍后重试。");
    const result = changeQueue(this.store, sessionId, operation, !!running && !running.controller.signal.aborted);
    if (operation.action === "resume" && !running) await this.startNext(sessionId);
    return { prompt: result.prompt };
  }

  private async sendNow(session: AgentSessionRecord, operation: ImmediateOperation, turn?: RunningTurn) {
    const item = prepareImmediate(this.store, this.adapters, session, operation, turn);
    const sessionId = session.id;
    try {
      if (operation.sendNow?.kind === "steer") {
        if (!turn || typeof turn.input !== "function") throw new Error("当前回合不再接受补充指令。");
        turn.steering = steerPrompt(this.store, sessionId, turn, turn.input, item);
        const result = await turn.steering;
        if (!result.deliveryError) this.events.onMessagesUpdated(sessionId, this.store.listSessionMessages(sessionId));
        return result;
      }
      if (turn) {
        if (operation.sendNow?.kind !== "interrupt" || turn.input !== "interrupt" || turn.controller.signal.aborted)
          throw new Error("当前回合已变更。");
        turn.controller.abort();
        await turn.done;
        const current = this.store.getAgentSession(sessionId);
        if (!current || current.surface !== "chat" || current.status !== "idle" || current.activeTerminalId ||
            current.policy !== session.policy || turn.settingsRevision !== this.adapters.settings.settings.revision)
          throw new Error("会话或智能体设置已变更。");
      }
      await this.sendMessage(sessionId, item.prompt, item.images, item);
      return {};
    } catch {
      changeQueue(this.store, sessionId, { action: "pause" }, false);
      return { deliveryError: "无法立即发送，消息已保留。请检查会话和智能体设置后重试。" };
    } finally {
      if (turn) {
        turn.sendingId = undefined;
        this.events.onTurnChanged();
      }
    }
  }

  private async startNext(sessionId: string) {
    if (this.stopping || this.activeTurns.has(sessionId)) return;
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
    queued?: string | Selection
  ): Promise<{ userMessage: SessionMessageRecord; assistantMessage: SessionMessageRecord }> {
    const session = this.store.getAgentSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (this.stopping) throw new Error("服务正在退出。");
    const queuedId = typeof queued === "string" ? queued : queued?.id;
    if (queuedId && (session.surface !== "chat" || session.activeTerminalId)) throw new Error("请先切回聊天。");
    if (this.activeTurns.has(sessionId)) {
      throw new Error("A turn is already running in this session. Wait or abort it first.");
    }
    prompt = validatePrompt(this.adapters, session, prompt, images);
    if (session.surface === "cli") {
      // Automatically adopt CLI transcript and switch to chat before executing structured turn
      const switched = await this.switchSurface(sessionId, "chat");
      if (switched.preservedTerminal) throw new Error("未找到可续接的会话，终端已保留。请新建聊天后发送。");
    }

    const currentSession = this.store.getAgentSession(sessionId)!;
    const bot = currentSession.botId ? this.store.getRoleBot(currentSession.botId) : undefined;
    if (currentSession.botId && !bot) throw new Error("这个 Bot 已被移除，请新建聊天");
    if (this.activeTurns.has(sessionId)) throw new Error("请等待本轮结束。");
    const wt = this.store.getWorktree(currentSession.worktreeId);
    if (!wt) {
      throw new Error(`Worktree not found: ${currentSession.worktreeId}`);
    }

    const userMessage = userInput(sessionId, prompt, images);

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

    const controller = new AbortController();
    const adapter = this.adapters.get(currentSession.providerId);
    let accText = "";
    let accThinking = "";
    const toolMap = new Map<string, SessionToolEvent>();
    const finishTools = (status: "done" | "error") => Array.from(toolMap.values(), tool =>
      tool.status === "running" ? { ...tool, status } : tool);

    const launchEnv = this.adapters.settings.getEnv(currentSession.providerId);
    const turn: RunningTurn = {
      id: assistantMessage.id, controller, settingsRevision: this.adapters.settings.settings.revision,
      partial: () => ({ content: accText, thinking: accThinking, toolEvents: [...toolMap.values()] }),
    };
    this.activeTurns.set(sessionId, turn);
    try {
      this.store.runInTx(() => {
        if (typeof queued === "object") allowSelected(this.store.db, sessionId, queued);
        this.store.insertSessionMessage(userMessage, images, queuedId);
        this.store.insertSessionMessage(assistantMessage);
        this.store.updateAgentSession(sessionId, { status: "running", lastError: undefined });
      });
    } catch (error) {
      this.activeTurns.delete(sessionId);
      throw error;
    }
    this.events.onMessagesUpdated(sessionId, this.store.listSessionMessages(sessionId));
    // Execute turn asynchronously so HTTP returns immediately while WS streams live deltas
    const done = adapter
      .runTurn(
        {
          sessionId,
          providerId: currentSession.providerId,
          model: currentSession.model,
          effort: currentSession.effort,
          systemPrompt: bot ? [bot.systemPrompt, ...bot.memoryRules].join("\n") : undefined,
          interactiveChat: !bot,
          onInput: input => {
            if (this.activeTurns.get(sessionId) !== turn || controller.signal.aborted || turn.input === input) return;
            turn.input = input;
            this.events.onTurnChanged();
          },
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
      .finally(() => {
        turn.input = undefined;
        return turn.steering;
      })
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
        this.activeTurns.delete(sessionId);
        this.pending.delete(done);
        if (!this.stopping && !controller.signal.aborted) {
          void this.startNext(sessionId).catch(error => {
            this.store.updateAgentSession(sessionId, { status: "error", lastError: String(error) }, "session.queue.paused");
          });
        }
      });
    turn.done = done;
    this.pending.add(done);

    return { userMessage, assistantMessage };
  }

  abortTurn(sessionId: string, turnId?: string): boolean {
    const turn = this.activeTurns.get(sessionId);
    if (!turn || turnId !== undefined && turn.id !== turnId || turn.controller.signal.aborted) return false;
    turn.controller.abort();
    this.events.onTurnChanged();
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
      if (this.activeTurns.has(sessionId)) {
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
        policy: session.policy,
        cwd: wt.path,
      });

      const launchWarning = existingTerminal ? undefined : await this.prepareTerminal(session.providerId, launch, wt.id);
      const current = this.store.getAgentSession(sessionId);
      if (this.stopping || this.activeTurns.has(sessionId) || !current || current.updatedAt !== session.updatedAt ||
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
        if (turn.role === "user" && bot) {
          if (session.providerId === "codex") {
            content = content.replace(/^\[System Instructions\]\n[\s\S]*?\n\n\[User Request\]\n/, "");
          } else if (session.providerId === "gemini" && context && content.startsWith(context + "\n\n")) {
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
    if (this.activeTurns.has(sessionId)) throw new Error("请先停止运行，再删除会话");
    const session = this.store.getAgentSession(sessionId);
    if (session?.activeTerminalId) {
      this.ptys.closeSession(session.activeTerminalId);
    }
    this.store.deleteAgentSession(sessionId);
  }

  async disposeAll(): Promise<void> {
    this.stopping = true;
    for (const turn of this.activeTurns.values()) {
      turn.controller.abort();
    }
    await Promise.allSettled([...this.pending]);
    this.activeTurns.clear();
  }
}
