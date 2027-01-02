import { invalidateFiles } from "../workbench/fileCache";
import { create } from "zustand";
import { applyTurnDelta, ForkReviewRequired, HistoryForkRequired, TerminalShellError } from "@flow/shared";
import { botForWorktree, queueRequest, reconcileRemoved, useBuffers, useDesk } from "../workbench/desk";
import type {
  AgentStreamEvent,
  AppStateSnapshot,
  CliReturnWarning,
  FlowCommand,
  FlowCommandResultMap,
  PluginConsent,
  SessionMessageRecord,
  SessionSurfaceMode,
  TeamRoomMessageRecord,
  WorktreeDiffSnapshot,
  WsClientMessage,
  WsServerMessage,
} from "@flow/shared";

export type NavSection = "workspace" | "plans" | "workflows" | "teamwork" | "inbox";
export type TicketScope = "project" | "all";

// Startup can reuse a running server. Older servers ignore scope fields on
// /api/command and would silently include the entire conversation.
export const scopedCommandPath = "/api/command/scoped";
export const unsupportedContext = "无法确认发送范围，本次操作已停止。请更新并重启 Flow 本地服务后重试。";

const TICKET_SCOPE_KEY = "flow.ticketScope";

export const useTicketScope = create<{
  scope: TicketScope;
  setScope: (scope: TicketScope) => void;
}>((set) => ({
  scope: typeof localStorage !== "undefined" && localStorage.getItem(TICKET_SCOPE_KEY) === "all" ? "all" : "project",
  setScope: (scope) => {
    try { localStorage.setItem(TICKET_SCOPE_KEY, scope); } catch { /* ignore */ }
    set({ scope });
  },
}));

type PtyListener = (
  event: { type: "scrollback" | "output"; data: string } | { type: "exit"; exitCode: number }
) => void;

const ptyListeners = new Map<string, Set<PtyListener>>();
let activeSocket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let diffRequest = 0;

// A full or read-only profile must not discard a snapshot before its drafts render.
function rememberSelection(id: string | null, groupId?: string) {
  try {
    if (id) localStorage.setItem("flow.selected", id);
    else localStorage.removeItem("flow.selected");
    if (groupId) localStorage.setItem("flow.selectedGroup", groupId);
    else localStorage.removeItem("flow.selectedGroup");
  } catch { /* The current selection is still available in memory. */ }
}

export function subscribePtyStream(terminalId: string, listener: PtyListener): () => void {
  let set = ptyListeners.get(terminalId);
  if (!set) {
    set = new Set();
    ptyListeners.set(terminalId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (!set?.size) {
      ptyListeners.delete(terminalId);
      sendWsFrame({ kind: "pty.detach", terminalId });
    }
  };
}

export function sendWsFrame(frame: WsClientMessage): boolean {
  if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
    activeSocket.send(JSON.stringify(frame));
    return true;
  }
  return false;
}

export function applyStreamEvent(
  messages: SessionMessageRecord[],
  messageId: string,
  event: AgentStreamEvent,
  revision?: number,
): SessionMessageRecord[] {
  if (event.type === "prompt_suggestion") {
    const last = messages.at(-1);
    if (last?.id !== messageId || last.role !== "assistant" || last.status !== "completed") return messages;
    return [...messages.slice(0, -1), { ...last, promptSuggestion: event.text }];
  }
  return messages.map(previous => previous.id === messageId ? applyTurnDelta(previous, event, revision) : previous);
}

export interface FlowUiState {
  serverUrl: string;
  connected: boolean;
  connectionId?: string;
  pluginRevision: number;
  pluginConfirmations: PluginConsent[];
  snapshot: AppStateSnapshot;
  // The UI snapshot can also receive partial HTTP acknowledgements. Only the
  // current socket's initial state.snapshot can establish live capabilities.
  socketSnapshot?: AppStateSnapshot;
  activeNav: NavSection;
  selectedProjectId: string | null;
  selectedGroupId?: string;
  selectedWorktreeId: string | null;
  back: string[];
  forward: string[];
  ready: boolean;
  messagesBySession: Record<string, SessionMessageRecord[]>;
  roomMessagesByRoom: Record<string, TeamRoomMessageRecord[]>;
  activeDiff: WorktreeDiffSnapshot | null;
  diffLoading: boolean;
  switchingSurface: boolean;
  switchingSessionId?: string;
  sessionNotice: string | null;
  lastError: string | TerminalShellError | null;
  surfaceError: { sessionId: string; cause: unknown } | null;

  initialize: () => Promise<void>;
  setActiveNav: (nav: NavSection) => void;
  selectWorktree: (worktreeId: string, navigating?: boolean, keepNav?: boolean, groupId?: string) => void;
  navigate: (direction: "back" | "forward") => void;
  clearError: () => void;
  setSessionNotice: (notice: string | null) => void;

  dispatchCommand: <C extends FlowCommand>(cmd: C, signal?: AbortSignal) => Promise<FlowCommandResultMap[C["type"]]>;
  fetchSessionMessages: (sessionId: string, verify?: (rows: SessionMessageRecord[]) => void) => Promise<void>;
  fetchRoomMessages: (roomId: string, verify?: (rows: TeamRoomMessageRecord[]) => void) => Promise<void>;
  switchSessionSurface: (sessionId: string, targetSurface: SessionSurfaceMode,
    confirmClose?: (reason: CliReturnWarning["reason"]) => Promise<boolean | "retry">) => Promise<void>;
  syncSessionTranscript: (sessionId: string) => Promise<number>;
  refreshDiff: (worktreeId?: string) => Promise<void>;
  fetchBranches: (projectId: string) => Promise<string[]>;
}

const EMPTY_SNAPSHOT: AppStateSnapshot = {
  projects: [],
  worktrees: [],
  terminals: [],
  agentSessions: [],
  plans: [],
  workflows: [],
  workflowRuns: [],
  roleBots: [],
  teamPipelines: [],
  teamRooms: [],
  ticketEpics: [],
  teamTickets: [],
  ticketVerifications: [],
  uiReviewItems: [],
  teamHub: { paired: false, connected: false, members: [] },
  localTempTickets: [],
  decisionGates: [],
  installedAgents: [],
  recentEvents: [],
};

export const useFlowStore = create<FlowUiState>((set, get) => ({
  serverUrl: "http://127.0.0.1:4317",
  connected: false,
  pluginRevision: 0,
  pluginConfirmations: [],
  snapshot: EMPTY_SNAPSHOT,
  activeNav: "workspace",
  selectedProjectId: null,
  selectedWorktreeId: null,
  back: [],
  forward: [],
  ready: false,
  messagesBySession: {},
  roomMessagesByRoom: {},
  activeDiff: null,
  diffLoading: false,
  switchingSurface: false,
  sessionNotice: null,
  lastError: null,
  surfaceError: null,

  initialize: async () => {
    let resolvedUrl = "http://127.0.0.1:4317";
    if (window.flowDesktop) {
      try {
        resolvedUrl = await window.flowDesktop.getServerUrl();
      } catch {
        // Fallback to default local port
      }
    }
    set({ serverUrl: resolvedUrl });

    const connectWs = () => {
      if (
        activeSocket &&
        (activeSocket.readyState === WebSocket.OPEN ||
          activeSocket.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }
      const wsUrl = resolvedUrl.replace(/^http/, "ws") + "/ws";
      const ws = new WebSocket(wsUrl);
      activeSocket = ws;
      if (get().connected) set({ connected: false, socketSnapshot: undefined, connectionId: undefined });

      ws.onopen = () => {
        if (ws !== activeSocket) return;
        set({ connected: true });
        if (window.flowDesktop) sendWsFrame({ kind: "desktop.ready", activeWorktreeId: get().selectedWorktreeId ?? undefined });
      };

      ws.onmessage = (ev) => {
        if (ws !== activeSocket || ws.readyState !== WebSocket.OPEN) return;
        try {
          const msg = JSON.parse(String(ev.data)) as WsServerMessage;
          if (msg.kind === "plugin.changed") {
            set(s => ({ pluginRevision: s.pluginRevision + 1 }));
          } else if (msg.kind === "plugin.confirm" && window.flowDesktop) {
            set(s => ({ pluginConfirmations: [...s.pluginConfirmations, msg.request] }));
          } else if (msg.kind === "plugin.dismiss") {
            set(s => ({ pluginConfirmations: s.pluginConfirmations.filter(request => request.id !== msg.id) }));
          } else if (msg.kind === "files.changed") {
            invalidateFiles(msg.worktreeId);
          } else if (msg.kind === "state.snapshot" || msg.kind === "domain.event") {
            if (msg.kind === "domain.event" && !get().socketSnapshot) return;
            if (msg.kind === "state.snapshot") invalidateFiles();
            else if (["file.created", "file.saved", "directory.created", "file.renamed"].includes(msg.event.type))
              invalidateFiles(msg.event.entityId);
            const snap = msg.snapshot;
            const previous = get().snapshot;
            if (snap.agentSettings && previous.agentSettings && snap.agentSettings.revision < previous.agentSettings.revision) {
              snap.agentSettings = previous.agentSettings;
              snap.installedAgents = previous.installedAgents;
            }
            const prevWtId = get().selectedWorktreeId;
            let preferred = prevWtId;
            let groupId = get().selectedGroupId;
            try {
              if (!preferred) groupId = localStorage.getItem("flow.selectedGroup") ?? undefined;
              preferred ??= localStorage.getItem("flow.selected");
            } catch { /* Storage unavailable. */ }
            const exists = (id: string | null) => snap.worktrees.some(w => w.id === id);
            const nextWt = exists(preferred) ? preferred : snap.worktrees[0]?.id ?? null;
            const nextProj =
              snap.worktrees.find((w) => w.id === nextWt)?.projectId ??
              snap.projects[0]?.id ??
              null;

            const cleanup = msg.kind === "state.snapshot" || /\.(removed|deleted)$/.test(msg.event.type);
            reconcileRemoved(snap, cleanup);
            if (groupId && !snap.flowProjects?.some(p => p.revision && p.groups.some(g => g.id === groupId &&
                g.bindings.some(b => b.worktreeId === nextWt)))) groupId = undefined;
            if (cleanup || groupId !== get().selectedGroupId) rememberSelection(nextWt, groupId);
            if (nextWt) useDesk.getState().sync(nextWt, snap);
            set({
              snapshot: snap,
              socketSnapshot: snap,
              ...(msg.kind === "state.snapshot" && msg.connectionId ? { connectionId: msg.connectionId } : {}),
              ...(cleanup ? {
                messagesBySession: Object.fromEntries(Object.entries(get().messagesBySession)
                  .filter(([id]) => snap.agentSessions.some(s => s.id === id))),
                roomMessagesByRoom: Object.fromEntries(Object.entries(get().roomMessagesByRoom)
                  .filter(([id]) => snap.teamRooms.some(room => room.id === id))),
              } : {}),
              ready: true,
              selectedProjectId: nextProj,
              selectedGroupId: groupId,
              selectedWorktreeId: nextWt,
              back: get().back.filter(exists),
              forward: get().forward.filter(exists),
              activeDiff: nextWt === prevWtId ? get().activeDiff : null,
            });

            if (nextWt && (nextWt !== prevWtId || msg.kind === "state.snapshot" && !get().activeDiff)) {
              void get().refreshDiff(nextWt);
            }
          } else if (msg.kind === "desktop.request" && window.flowDesktop) {
            const respond = (response: WsClientMessage) => {
              if (ws === activeSocket) sendWsFrame(response);
            };
            void import("../workbench/cliNavigation").then(module => module.navigate(msg.worktreeId, msg.request))
              .then(result => respond({ kind: "desktop.response", id: msg.id, result }))
              .catch(error => respond({ kind: "desktop.response", id: msg.id, error: String(error.message ?? error) }));
          } else if (msg.kind === "pty.scrollback") {
            const subs = ptyListeners.get(msg.terminalId);
            subs?.forEach((fn) => fn({ type: "scrollback", data: msg.data }));
          } else if (msg.kind === "pty.output") {
            const subs = ptyListeners.get(msg.terminalId);
            subs?.forEach((fn) => fn({ type: "output", data: msg.data }));
          } else if (msg.kind === "pty.exit") {
            const subs = ptyListeners.get(msg.terminalId);
            subs?.forEach((fn) => fn({ type: "exit", exitCode: msg.exitCode }));
          } else if (msg.kind === "session.messages") {
            set((state) => ({
              messagesBySession: {
                ...state.messagesBySession,
                [msg.sessionId]: msg.messages,
              },
            }));
          } else if (msg.kind === "team.room.messages") {
            set((state) => ({
              roomMessagesByRoom: {
                ...state.roomMessagesByRoom,
                [msg.roomId]: msg.messages,
              },
            }));
          } else if (msg.kind === "session.stream") {
            set((state) => {
              const current = state.messagesBySession[msg.sessionId] ?? [];
              return {
                messagesBySession: {
                  ...state.messagesBySession,
                  [msg.sessionId]: applyStreamEvent(current, msg.messageId, msg.event, msg.revision),
                },
              };
            });
          } else if (msg.kind === "worktree.diff") {
            if (msg.diff.worktreeId === get().selectedWorktreeId) {
              set({ activeDiff: msg.diff });
            }
          }
        } catch {
          // Ignore malformed WS message
        }
      };

      ws.onclose = () => {
        if (ws !== activeSocket) return;
        // A reconnect opens before the new snapshot arrives. Don't briefly
        // show a stale reading if the model or turn changed while offline.
        set(({ snapshot }) => ({
          connected: false,
          connectionId: undefined,
          pluginConfirmations: [],
          socketSnapshot: undefined,
          snapshot: { ...snapshot, agentSessions: snapshot.agentSessions.map(session =>
            session.contextUsage ? { ...session, contextUsage: undefined } : session) },
        }));
        activeSocket = null;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(connectWs, 1200);
      };
    };

    connectWs();
  },

  setActiveNav: (nav) => set({ activeNav: nav }),

  selectWorktree: (worktreeId, navigating = false, keepNav = false, groupId) => {
    const { snapshot, selectedWorktreeId, back, activeNav } = get();
    const wt = snapshot.worktrees.find((w) => w.id === worktreeId);
    rememberSelection(worktreeId, groupId);
    if (wt) useDesk.getState().sync(worktreeId, snapshot);
    const nextNav = keepNav ? activeNav : "workspace";
    if (selectedWorktreeId === worktreeId) {
      set({ activeNav: nextNav, selectedGroupId: groupId });
      return;
    }
    set({
      activeNav: nextNav,
      activeDiff: null,
      ...(!navigating && selectedWorktreeId ? { back: [...back.slice(-79), selectedWorktreeId], forward: [] } : {}),
      selectedWorktreeId: worktreeId,
      selectedGroupId: groupId,
      selectedProjectId: wt?.projectId ?? get().selectedProjectId,
      sessionNotice: null,
    });
    void get().refreshDiff(worktreeId);
  },

  navigate: (direction) => {
    const { selectedWorktreeId: current, back, forward } = get();
    const id = (direction === "back" ? back : forward).at(-1);
    if (!id || !current) return;
    set(direction === "back"
      ? { back: back.slice(0, -1), forward: [...forward, current] }
      : { forward: forward.slice(0, -1), back: [...back, current] });
    get().selectWorktree(id, true);
  },

  clearError: () => set({ lastError: null, surfaceError: null }),
  setSessionNotice: (notice) => set({ sessionNotice: notice }),

  dispatchCommand: async <C extends FlowCommand>(
    cmd: C, signal?: AbortSignal
  ): Promise<FlowCommandResultMap[C["type"]]> => {
    const { serverUrl } = get();
    const panelQuery = cmd.type === "terminal.resources" || cmd.type === "usage.history" || cmd.type === "messages.search";
    const timeout = cmd.type === "files.check" || cmd.type === "files.checkOpen" || cmd.type === "files.symbols" || panelQuery
      ? AbortSignal.timeout(10_000) : undefined;
    const localGitError = cmd.type.startsWith("worktree.history") || cmd.type.startsWith("delivery.") ||
      /^worktree\.(catalog|compare|mergePatch|localChanges|mergeState|stagedPatch|conflictFile|integrate)$/.test(cmd.type);
    const localUiArtifactError = cmd.type === "uiReview.artifact.read" || cmd.type === "uiReview.artifacts.scan";
    const requestSignal = signal && timeout ? AbortSignal.any([signal, timeout]) : signal ?? timeout;
    const scoped = cmd.type === "ticket.split.propose" || cmd.type === "session.promoteSideQuestion" ||
      cmd.type === "session.sideQuestion";
    const res = await fetch(serverUrl + (scoped ? scopedCommandPath : "/api/command"), {
      method: "POST",
      signal: requestSignal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cmd),
    }).catch(error => {
      if (cmd.type === "session.fork" && get().snapshot.agentSessions.some(s => s.id === cmd.sessionId && s.providerId === "codex"))
        throw new Error("未收到分叉结果。Codex 可能已创建副本，请先核对会话历史中的最后一轮回答。重新点击分叉会先检查上次请求。");
      const message = "无法连接本地运行时，请稍后重试。";
      if ((localGitError || panelQuery || cmd.type.startsWith("plugin.")) && !signal?.aborted) throw new Error(message);
      const localFileError = ["files.list", "files.find", "files.read", "files.search", "files.check", "files.checkOpen", "files.symbols"].includes(cmd.type);
      if (!localFileError && !localUiArtifactError && cmd.type !== "review.notes" && cmd.type !== "terminal.shells" && cmd.type !== "services.list" && cmd.type !== "agents.discover" && cmd.type !== "system.preflight" && !signal?.aborted) {
        set({ lastError: message, surfaceError: null });
      }
      throw error;
    });
    if (scoped && res.status === 404) throw new Error(unsupportedContext);
    const payload = (await res.json()) as {
      ok: boolean;
      result?: FlowCommandResultMap[C["type"]];
      error?: string;
      code?: string;
      forkReview?: ForkReviewRequired["review"];
    };
    if (!res.ok || !payload.ok || payload.result === undefined) {
      if (cmd.type === "session.fork" && payload.forkReview) throw new ForkReviewRequired(payload.forkReview);
      const errMsg = payload.error || `Command ${cmd.type} failed (${res.status})`;
      if (panelQuery || cmd.type.startsWith("plugin.")) throw new Error(errMsg);
      if (cmd.type === "session.fork" && payload.code === "history-fork") throw new HistoryForkRequired(errMsg);
      if (cmd.type === "session.rewind" || cmd.type === "session.rewind.preview") throw new Error(errMsg);
      if (cmd.type === "terminal.create" && payload.code === TerminalShellError.code) throw new TerminalShellError(errMsg);
      if (!cmd.type.startsWith("files.") && !localGitError && !localUiArtifactError && cmd.type !== "review.notes" && cmd.type !== "terminal.shells" && cmd.type !== "services.list" && cmd.type !== "agents.discover" && cmd.type !== "system.preflight") {
        set({ lastError: errMsg, surfaceError: null });
      }
      throw new Error(errMsg);
    }
    return payload.result;
  },

  fetchSessionMessages: async (sessionId, verify) => {
    const server = get().serverUrl;
    const previous = get().messagesBySession[sessionId];
    try {
      const res = await fetch(
        `${server}/api/sessions/${encodeURIComponent(sessionId)}/messages`,
        verify ? { cache: "no-store", signal: AbortSignal.timeout(8000) } : undefined,
      );
      const json = (await res.json()) as { ok: boolean; messages?: SessionMessageRecord[] };
      if (!res.ok || !json.ok || !Array.isArray(json.messages) || get().serverUrl !== server) throw new Error();
      if (verify && json.messages.some(m => m.sessionId !== sessionId)) throw new Error();
      verify?.(json.messages);
      if (previous === get().messagesBySession[sessionId]) {
        set((state) => ({
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: json.messages!,
          },
        }));
      }
    } catch {
      // A background refresh can keep cached rows. An explicit source link
      // must never trust a previously readable transcript after a failed read.
      if (verify) throw new Error("暂时无法读取来源消息，请稍后重试。");
    }
  },

  fetchRoomMessages: async (roomId, verify) => {
    const server = get().serverUrl;
    const previous = get().roomMessagesByRoom[roomId];
    try {
      const res = await fetch(
        `${server}/api/team/rooms/${encodeURIComponent(roomId)}/messages`,
        verify ? { cache: "no-store", signal: AbortSignal.timeout(8000) } : undefined,
      );
      const json = (await res.json()) as { ok: boolean; messages?: TeamRoomMessageRecord[] };
      if (!res.ok || !json.ok || !Array.isArray(json.messages) || get().serverUrl !== server) throw new Error();
      if (verify && json.messages.some(m => m.roomId !== roomId)) throw new Error();
      verify?.(json.messages);
      if (previous === get().roomMessagesByRoom[roomId]) {
        set((state) => ({
          roomMessagesByRoom: {
            ...state.roomMessagesByRoom,
            [roomId]: json.messages!,
          },
        }));
      }
    } catch {
      if (verify) throw new Error("暂时无法读取来源消息，请稍后重试。");
    }
  },

  switchSessionSurface: async (sessionId, targetSurface, confirmClose) => {
    if (get().switchingSurface) return;
    const previous = get().surfaceError;
    const inView = () => {
      const { selectedWorktreeId, activeNav } = get();
      const layout = selectedWorktreeId && useDesk.getState().layouts[selectedWorktreeId];
      return activeNav === "workspace" && layout && layout.groups[layout.focused]?.active === sessionId;
    };
    const startedHere = inView();
    const movedAway = () => startedHere && !inView();
    set({ switchingSurface: true, switchingSessionId: sessionId, sessionNotice: null });
    try {
      const sourceTerminalId = targetSurface === "chat"
        ? get().snapshot.agentSessions.find(s => s.id === sessionId)?.activeTerminalId
        : undefined;
      const command = { type: "session.switchSurface", sessionId, targetSurface, sourceTerminalId } as const;
      let res = await get().dispatchCommand(command);
      while (res.terminalWarning) {
        const { reason, token } = res.terminalWarning;
        const choice = !movedAway() && await confirmClose?.(reason);
        if (!choice || movedAway() || choice === "retry" && reason !== "unknown") {
          const terminalId = sourceTerminalId ?? res.session.activeTerminalId;
          if (reason === "other" && terminalId) {
            await get().dispatchCommand({ type: "session.cancelTerminalClose", sessionId, terminalId, token });
          }
          return;
        }
        // A transient process snapshot during CLI startup can be unreadable.
        // A retry checks the same terminal from scratch and never authorizes a
        // close if another task has since appeared.
        if (choice === "retry") {
          const current = get().snapshot.agentSessions.find(s => s.id === sessionId);
          if (current?.surface !== "cli" || current.activeTerminalId !== sourceTerminalId ||
              current.providerSessionId !== res.session.providerSessionId) throw new Error("会话状态已变更，请重新打开会话。");
          res = await get().dispatchCommand(command);
          continue;
        }
        if (reason === "other") {
          res = await get().dispatchCommand({ ...command, confirmTerminalClose: token });
          if (res.terminalWarning) throw new Error("终端任务已变更，请重新返回聊天。");
        }
        break;
      }
      const draft = useBuffers.getState().prompts[sessionId];
      if (targetSurface === "cli") {
        if (!movedAway()) set({ sessionNotice: draft ? "已切换至 CLI，聊天草稿已保留，未发送到终端。" : "已切换至 CLI" });
      } else if (res.preservedTerminal || res.terminalWarning?.reason === "unknown") {
        const { providerId, policy, model, effort, fast, botId, worktreeId } = res.session;
        // There was no server-side transition. Never replace the new foreground
        // tab, nor transfer its input if the user left during transcript lookup.
        if (movedAway() || !get().snapshot.agentSessions.some(s => s.id === sessionId && s.worktreeId === worktreeId &&
            s.surface === "cli" && s.activeTerminalId === sourceTerminalId && s.providerId === providerId)) return;
        const desk = useDesk.getState();
        const bot = botForWorktree(get().snapshot, worktreeId, botId);
        if (botId && !bot) {
          set({ sessionNotice: "当前项目不可使用这个 Bot，已保留终端。" });
          return;
        }
        const tab = desk.createDraft(get().snapshot, bot, providerId);
        desk.open(worktreeId, { ...tab, providerId, policy, model, effort, ...(fast !== undefined ? { fast } : {}) });
        // A fresh CLI may have no transcript at all. Keep the user's unsent
        // input editable without copying any CLI messages or retry receipts.
        const restore = draft && !queueRequest(draft) && (!botId || bot);
        if (restore) {
          useBuffers.setState(state => {
            const prompts = { ...state.prompts, [tab.id]: draft };
            delete prompts[sessionId];
            return { prompts };
          });
        }
        set({ sessionNotice: (res.preservedTerminal ? "无法确认可续接的记录，已保留终端并打开新聊天。" :
          "已保留终端并打开新聊天。原会话仍在 CLI 中。") + (restore ? "未发送的草稿已移到新聊天。" : "") });
      } else {
        await get().fetchSessionMessages(sessionId);
        const notice = res.importedCount > 0 ? `已从 CLI 同步 ${res.importedCount} 条消息` : "已返回聊天";
        if (!movedAway()) set({ sessionNotice: (res.detachedTerminal ? notice + "。原智能体已退出，终端已保留。" : notice) +
          (draft ? " · 已恢复聊天草稿" : "") });
      }
      // Only a completed retry of this session supersedes its own error.
      if (previous?.sessionId === sessionId && get().surfaceError === previous &&
          get().lastError === (previous.cause instanceof Error ? previous.cause.message : String(previous.cause))) {
        get().clearError();
      }
    } catch (cause) {
      set({ lastError: cause instanceof Error ? cause.message : String(cause), surfaceError: { sessionId, cause } });
      throw cause;
    } finally {
      set({ switchingSurface: false, switchingSessionId: undefined });
    }
  },

  syncSessionTranscript: async (sessionId) => {
    const previous = get().messagesBySession[sessionId];
    const res = await get().dispatchCommand({
      type: "session.syncTranscript",
      sessionId,
    });
    set((state) => ({
      messagesBySession: state.messagesBySession[sessionId] !== previous ? state.messagesBySession : {
        ...state.messagesBySession,
        [sessionId]: res.messages,
      },
      sessionNotice:
        res.importedCount > 0
          ? `已从本地记录同步 ${res.importedCount} 条新消息`
          : "未发现新的本地消息",
    }));
    return res.importedCount;
  },

  refreshDiff: async (worktreeId) => {
    const targetId = worktreeId ?? get().selectedWorktreeId;
    if (!targetId) {
      set({ activeDiff: null });
      return;
    }
    const request = ++diffRequest;
    set({ diffLoading: true });
    try {
      const res = await fetch(
        `${get().serverUrl}/api/worktrees/${encodeURIComponent(targetId)}/diff?scope=uncommitted`
      );
      const json = (await res.json()) as { ok: boolean; diff?: WorktreeDiffSnapshot };
      if (request !== diffRequest || targetId !== get().selectedWorktreeId) return;
      if (json.ok && json.diff) {
        set({ activeDiff: json.diff, diffLoading: false });
      } else {
        set({ diffLoading: false });
      }
    } catch {
      if (request === diffRequest) set({ diffLoading: false });
    }
  },

  fetchBranches: async (projectId) => {
    try {
      const res = await fetch(
        `${get().serverUrl}/api/branches?projectId=${encodeURIComponent(projectId)}`
      );
      const json = (await res.json()) as { ok: boolean; branches?: string[] };
      return json.ok && json.branches ? json.branches : [];
    } catch {
      return [];
    }
  },
}));

let lastSyncedProxyKey: string | null = null;

function proxySyncKey(proxy: NonNullable<AppStateSnapshot["networkProxy"]>): string {
  return JSON.stringify([
    proxy.mode,
    proxy.httpProxy,
    proxy.httpsProxy,
    proxy.allProxy,
    proxy.noProxy,
    proxy.applyToAgents,
    proxy.applyToTerminals,
    proxy.applyToServerRequests,
    proxy.applyToBrowser,
    proxy.updatedAt ?? "",
  ]);
}

useFlowStore.subscribe((state, previous) => {
  if (state.connected && state.selectedWorktreeId !== previous.selectedWorktreeId &&
      typeof window !== "undefined" && window.flowDesktop)
    sendWsFrame({ kind: "desktop.ready", activeWorktreeId: state.selectedWorktreeId ?? undefined });

  const proxy = state.snapshot.networkProxy;
  if (proxy && typeof window !== "undefined" && window.flowDesktop?.applyProxy) {
    const key = proxySyncKey(proxy);
    if (key !== lastSyncedProxyKey) {
      lastSyncedProxyKey = key;
      void window.flowDesktop.applyProxy(proxy).catch(() => {});
    }
  }
});
