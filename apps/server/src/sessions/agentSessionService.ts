import { randomUUID } from "node:crypto";
import type {
  AgentProviderId,
  AgentSessionRecord,
  AgentStreamEvent,
  ChatImage,
  FlowCommand,
  PermissionPolicy,
  SessionMessageRecord,
  SessionSurfaceMode,
  SessionToolEvent,
  TerminalSessionRecord,
} from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { changeQueue, nextPrompt, type QueueOperation } from "../db/promptQueue.js";
import type { PtySessionManager } from "../pty/ptyManager.js";
import { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import { TranscriptResolver } from "./transcriptResolver.js";
import { validateImages } from "./chatImages.js";

export interface SessionServiceEvents {
  onStreamEvent: (sessionId: string, messageId: string, event: AgentStreamEvent) => void;
  onMessagesUpdated: (sessionId: string, messages: SessionMessageRecord[]) => void;
  onWorktreeMayHaveChanged: (worktreeId: string) => void;
}

export class AgentSessionService {
  private readonly activeControllers = new Map<string, AbortController>();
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

  createSession(params: {
    worktreeId: string;
    providerId: AgentProviderId;
    title?: string;
    model?: string;
    effort?: string;
    botId?: string;
    policy?: PermissionPolicy;
    surface?: SessionSurfaceMode;
  }): { session: AgentSessionRecord; terminal?: TerminalSessionRecord } {
    const wt = this.store.getWorktree(params.worktreeId);
    if (!wt) {
      throw new Error(`Worktree not found: ${params.worktreeId}`);
    }

    const bot = params.botId ? this.store.getRoleBot(params.botId) : undefined;
    if (params.botId && !bot) throw new Error("这个 Bot 已被移除");
    const model = params.model === undefined ? bot?.model : params.model.trim() || undefined;
    const effort = params.providerId === "codex" ? params.effort?.trim() || undefined : undefined;
    const now = new Date().toISOString();
    const surface: SessionSurfaceMode = params.surface ?? "chat";
    const policy: PermissionPolicy = params.policy ?? bot?.policy ?? "worktree_write";
    if (!["plan_readonly", "worktree_write"].includes(policy)) throw new Error("无效的权限");
    if (!["cli", "chat"].includes(surface)) throw new Error("无效的会话类型");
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
      terminal = this.ptys.createSession({
        worktreeId: wt.id,
        cwd: wt.path,
        title: `${params.providerId.toUpperCase()} CLI`,
        command: launch.command,
        linkedAgentSessionId: sessionId,
      });
      cliStartedAt = now;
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
      if (current.surface === "cli" || this.activeControllers.has(current.id)) {
        throw new Error("请先结束当前回合并切回聊天，再修改模型或权限");
      }
      if (params.model !== undefined) patch.model = params.model.trim() || undefined;
      if (params.effort !== undefined && current.providerId === "codex") {
        patch.effort = params.effort.trim() || undefined;
      }
      if (params.policy !== undefined) {
        if (!["plan_readonly", "worktree_write"].includes(params.policy)) throw new Error("无效的权限");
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
      if (images.length && !["codex", "mock"].includes(session.providerId)) throw new Error("当前智能体不支持图片附件。");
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
    if (images.length && !["codex", "mock"].includes(session.providerId)) throw new Error("当前智能体不支持图片附件。");
    if (!prompt.trim() && images.length) prompt = "请查看附图。";
    if (!prompt.trim()) throw new Error("消息不能为空");
    if (session.surface === "cli") {
      // Automatically adopt CLI transcript and switch to chat before executing structured turn
      await this.switchSurface(sessionId, "chat");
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

    // Execute turn asynchronously so HTTP returns immediately while WS streams live deltas
    const done = adapter
      .runTurn(
        {
          sessionId,
          providerId: currentSession.providerId,
          model: currentSession.model,
          effort: currentSession.effort,
          systemPrompt: bot ? [bot.systemPrompt, ...bot.memoryRules].join("\n") : undefined,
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
          })?.transcriptPath;

        this.store.updateAgentSession(
          sessionId,
          {
            providerSessionId: res.providerSessionId ?? currentSession.providerSessionId,
            transcriptPath: resolvedTranscript ?? currentSession.transcriptPath,
            status: "idle",
            lastError: undefined,
          },
          "session.turn.completed"
        );
        this.events.onMessagesUpdated(sessionId, this.store.listSessionMessages(sessionId));
        if (currentSession.policy === "worktree_write") {
          this.events.onWorktreeMayHaveChanged(wt.id);
        }
      })
      .catch((err) => {
        const isAborted = controller.signal.aborted;
        changeQueue(this.store, sessionId, { action: "pause" }, false);
        const errMsg = err instanceof Error ? err.message : String(err);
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
        this.activeControllers.delete(sessionId);
        this.pending.delete(done);
        if (!this.stopping && !controller.signal.aborted) {
          void this.startNext(sessionId).catch(error => {
            this.store.updateAgentSession(sessionId, { status: "error", lastError: String(error) }, "session.queue.paused");
          });
        }
      });
    this.pending.add(done);

    return { userMessage, assistantMessage };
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
  }> {
    const session = this.store.getAgentSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const wt = this.store.getWorktree(session.worktreeId);
    if (!wt) {
      throw new Error(`Worktree not found: ${session.worktreeId}`);
    }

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
        policy: session.policy,
        cwd: wt.path,
      });

      const terminal =
        existingTerminal ??
        this.ptys.createSession({
          worktreeId: wt.id,
          cwd: wt.path,
          title: `${session.providerId.toUpperCase()} CLI · ${session.providerSessionId ? session.providerSessionId.slice(0, 8) : "live"}`,
          command: launch.command,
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

    if (session.policy === "worktree_write") {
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
    });

    let importedCount = 0;
    let updatedSession = session;

    if (resolved) {
      const existingMessages = this.store.listSessionMessages(sessionId);
      // Native transcripts include the earlier structured turns as well. Match
      // each local copy once, then use the provider's identity for later turns.
      // A second "继续" is a separate user action even though the text repeats.
      const external = new Set(existingMessages.flatMap(m => m.externalId ? [m.externalId] : []));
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
