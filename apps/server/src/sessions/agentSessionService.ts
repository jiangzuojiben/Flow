import { randomUUID } from "node:crypto";
import type {
  AgentProviderId,
  AgentSessionRecord,
  AgentStreamEvent,
  PermissionPolicy,
  SessionMessageRecord,
  SessionSurfaceMode,
  SessionToolEvent,
  TerminalSessionRecord,
} from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import type { PtySessionManager } from "../pty/ptyManager.js";
import { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import { TranscriptResolver } from "./transcriptResolver.js";

export interface SessionServiceEvents {
  onStreamEvent: (sessionId: string, messageId: string, event: AgentStreamEvent) => void;
  onMessagesUpdated: (sessionId: string, messages: SessionMessageRecord[]) => void;
  onWorktreeMayHaveChanged: (worktreeId: string) => void;
}

export class AgentSessionService {
  private readonly activeControllers = new Map<string, AbortController>();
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
    policy?: PermissionPolicy;
    surface?: SessionSurfaceMode;
  }): { session: AgentSessionRecord; terminal?: TerminalSessionRecord } {
    const wt = this.store.getWorktree(params.worktreeId);
    if (!wt) {
      throw new Error(`Worktree not found: ${params.worktreeId}`);
    }

    const now = new Date().toISOString();
    const surface: SessionSurfaceMode = params.surface ?? "chat";
    const policy: PermissionPolicy = params.policy ?? "worktree_write";
    const sessionId = randomUUID();
    const initialProviderSessionId =
      params.providerId === "mock" ? `mock-${randomUUID().slice(0, 12)}` : undefined;

    let terminal: TerminalSessionRecord | undefined;
    let cliStartedAt: string | undefined;

    if (surface === "cli") {
      const adapter = this.adapters.get(params.providerId);
      const launch = adapter.buildInteractiveCliCommand({
        providerSessionId: initialProviderSessionId,
        model: params.model,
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
      model: params.model?.trim() || undefined,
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

  listMessages(sessionId: string): SessionMessageRecord[] {
    return this.store.listSessionMessages(sessionId);
  }

  async sendMessage(
    sessionId: string,
    prompt: string
  ): Promise<{ userMessage: SessionMessageRecord; assistantMessage: SessionMessageRecord }> {
    const session = this.store.getAgentSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (this.activeControllers.has(sessionId)) {
      throw new Error("A turn is already running in this session. Wait or abort it first.");
    }
    if (session.surface === "cli") {
      // Automatically adopt CLI transcript and switch to chat before executing structured turn
      await this.switchSurface(sessionId, "chat");
    }

    const currentSession = this.store.getAgentSession(sessionId)!;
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

    this.store.insertSessionMessage(userMessage);
    this.store.insertSessionMessage(assistantMessage);
    this.store.updateAgentSession(sessionId, { status: "running", lastError: undefined });
    this.events.onMessagesUpdated(sessionId, this.store.listSessionMessages(sessionId));

    const controller = new AbortController();
    this.activeControllers.set(sessionId, controller);

    const adapter = this.adapters.get(currentSession.providerId);
    let accText = "";
    let accThinking = "";
    const toolMap = new Map<string, SessionToolEvent>();

    // Execute turn asynchronously so HTTP returns immediately while WS streams live deltas
    void adapter
      .runTurn(
        {
          sessionId,
          providerId: currentSession.providerId,
          model: currentSession.model,
          cwd: wt.path,
          prompt,
          policy: currentSession.policy,
          providerSessionId: currentSession.providerSessionId,
        },
        (ev) => {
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
            toolMap.set(ev.tool.id, ev.tool);
          }
          this.events.onStreamEvent(sessionId, assistantMessage.id, ev);
        },
        controller.signal
      )
      .then((res) => {
        this.store.updateSessionMessage(assistantMessage.id, {
          content: res.outputText || accText,
          thinking: res.thinkingText || accThinking || undefined,
          toolEvents: Array.from(toolMap.values()),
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
        const errMsg = err instanceof Error ? err.message : String(err);
        this.store.updateSessionMessage(assistantMessage.id, {
          content: accText || (isAborted ? "[Turn aborted]" : `[Error] ${errMsg}`),
          thinking: accThinking || undefined,
          toolEvents: Array.from(toolMap.values()),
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
      });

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
      const existingFingerprints = new Set(
        existingMessages.map((m) => `${m.role}::${m.content.trim()}`)
      );

      for (const turn of resolved.turns) {
        if (this.store.hasMessageExternalId(sessionId, turn.externalId)) {
          continue;
        }
        const fp = `${turn.role}::${turn.content.trim()}`;
        if (existingFingerprints.has(fp)) {
          continue;
        }
        existingFingerprints.add(fp);

        this.store.insertSessionMessage({
          id: randomUUID(),
          sessionId,
          role: turn.role,
          source: "cli_imported",
          externalId: turn.externalId,
          content: turn.content,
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
    this.abortTurn(sessionId);
    const session = this.store.getAgentSession(sessionId);
    if (session?.activeTerminalId) {
      this.ptys.closeSession(session.activeTerminalId);
    }
    this.store.deleteAgentSession(sessionId);
  }

  disposeAll(): void {
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();
  }
}
