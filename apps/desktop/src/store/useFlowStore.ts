import { create } from "zustand";
import type {
  AgentStreamEvent,
  AppStateSnapshot,
  FlowCommand,
  FlowCommandResultMap,
  SessionMessageRecord,
  SessionSurfaceMode,
  TeamRoomMessageRecord,
  WorktreeDiffSnapshot,
  WsClientMessage,
  WsServerMessage,
} from "@flow/shared";

export type NavSection = "workspace" | "plans" | "workflows" | "teamwork" | "inbox";

type PtyListener = (
  event: { type: "scrollback" | "output"; data: string } | { type: "exit"; exitCode: number }
) => void;

const ptyListeners = new Map<string, Set<PtyListener>>();
let activeSocket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

export function subscribePtyStream(terminalId: string, listener: PtyListener): () => void {
  let set = ptyListeners.get(terminalId);
  if (!set) {
    set = new Set();
    ptyListeners.set(terminalId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

export function sendWsFrame(frame: WsClientMessage): void {
  if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
    activeSocket.send(JSON.stringify(frame));
  }
}

function applyStreamEvent(
  messages: SessionMessageRecord[],
  messageId: string,
  event: AgentStreamEvent
): SessionMessageRecord[] {
  return messages.map((msg) => {
    if (msg.id !== messageId) return msg;
    switch (event.type) {
      case "text_delta":
        return { ...msg, content: msg.content + event.text };
      case "thinking_delta":
        return { ...msg, thinking: (msg.thinking ?? "") + event.text };
      case "tool_activity": {
        const idx = msg.toolEvents.findIndex((t) => t.id === event.tool.id);
        const nextTools =
          idx === -1
            ? [...msg.toolEvents, event.tool]
            : msg.toolEvents.map((t, i) => (i === idx ? event.tool : t));
        return { ...msg, toolEvents: nextTools };
      }
      case "turn_done":
        return {
          ...msg,
          content: event.outputText || msg.content,
          status: "completed",
        };
      case "turn_error":
        return {
          ...msg,
          content: msg.content || `[Error] ${event.message}`,
          status: "error",
        };
      default:
        return msg;
    }
  });
}

interface FlowUiState {
  serverUrl: string;
  connected: boolean;
  snapshot: AppStateSnapshot;
  activeNav: NavSection;
  selectedProjectId: string | null;
  selectedWorktreeId: string | null;
  selectedTerminalId: string | null;
  selectedSessionId: string | null;
  messagesBySession: Record<string, SessionMessageRecord[]>;
  roomMessagesByRoom: Record<string, TeamRoomMessageRecord[]>;
  activeDiff: WorktreeDiffSnapshot | null;
  diffLoading: boolean;
  switchingSurface: boolean;
  sessionNotice: string | null;
  lastError: string | null;

  initialize: () => Promise<void>;
  setActiveNav: (nav: NavSection) => void;
  selectWorktree: (worktreeId: string) => void;
  selectTerminal: (terminalId: string | null) => void;
  selectSession: (sessionId: string | null) => void;
  clearError: () => void;
  setSessionNotice: (notice: string | null) => void;

  dispatchCommand: <C extends FlowCommand>(cmd: C) => Promise<FlowCommandResultMap[C["type"]]>;
  fetchSessionMessages: (sessionId: string) => Promise<void>;
  fetchRoomMessages: (roomId: string) => Promise<void>;
  switchSessionSurface: (sessionId: string, targetSurface: SessionSurfaceMode) => Promise<void>;
  syncSessionTranscript: (sessionId: string) => Promise<void>;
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
  decisionGates: [],
  installedAgents: [],
  recentEvents: [],
};

export const useFlowStore = create<FlowUiState>((set, get) => ({
  serverUrl: "http://127.0.0.1:4317",
  connected: false,
  snapshot: EMPTY_SNAPSHOT,
  activeNav: "workspace",
  selectedProjectId: null,
  selectedWorktreeId: null,
  selectedTerminalId: null,
  selectedSessionId: null,
  messagesBySession: {},
  roomMessagesByRoom: {},
  activeDiff: null,
  diffLoading: false,
  switchingSurface: false,
  sessionNotice: null,
  lastError: null,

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

      ws.onopen = () => {
        set({ connected: true });
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as WsServerMessage;
          if (msg.kind === "state.snapshot" || msg.kind === "domain.event") {
            const snap = msg.snapshot;
            const prevWtId = get().selectedWorktreeId;
            const wtStillExists = snap.worktrees.some((w) => w.id === prevWtId);
            const nextWt = wtStillExists ? prevWtId : snap.worktrees[0]?.id ?? null;
            const nextProj =
              snap.worktrees.find((w) => w.id === nextWt)?.projectId ??
              snap.projects[0]?.id ??
              null;

            const wtTerminals = snap.terminals.filter((t) => t.worktreeId === nextWt);
            const prevTermId = get().selectedTerminalId;
            const termExists = wtTerminals.some((t) => t.id === prevTermId);
            const nextTermId = termExists ? prevTermId : wtTerminals[0]?.id ?? null;

            const wtSessions = snap.agentSessions.filter((s) => s.worktreeId === nextWt);
            const prevSessId = get().selectedSessionId;
            const sessExists = wtSessions.some((s) => s.id === prevSessId);
            const nextSessId = sessExists ? prevSessId : wtSessions[0]?.id ?? null;

            set({
              snapshot: snap,
              selectedProjectId: nextProj,
              selectedWorktreeId: nextWt,
              selectedTerminalId: nextTermId,
              selectedSessionId: nextSessId,
            });

            if (nextWt && nextWt !== prevWtId) {
              void get().refreshDiff(nextWt);
            }
            if (nextSessId && nextSessId !== prevSessId) {
              void get().fetchSessionMessages(nextSessId);
            }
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
                  [msg.sessionId]: applyStreamEvent(current, msg.messageId, msg.event),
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
        set({ connected: false });
        activeSocket = null;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(connectWs, 1200);
      };
    };

    connectWs();
  },

  setActiveNav: (nav) => set({ activeNav: nav }),

  selectWorktree: (worktreeId) => {
    const { snapshot } = get();
    const wt = snapshot.worktrees.find((w) => w.id === worktreeId);
    const wtTerms = snapshot.terminals.filter((t) => t.worktreeId === worktreeId);
    const wtSessions = snapshot.agentSessions.filter((s) => s.worktreeId === worktreeId);
    const nextSessId = wtSessions[0]?.id ?? null;

    set({
      selectedWorktreeId: worktreeId,
      selectedProjectId: wt?.projectId ?? get().selectedProjectId,
      selectedTerminalId: wtTerms[0]?.id ?? null,
      selectedSessionId: nextSessId,
      sessionNotice: null,
    });
    void get().refreshDiff(worktreeId);
    if (nextSessId) {
      void get().fetchSessionMessages(nextSessId);
    }
  },

  selectTerminal: (terminalId) => set({ selectedTerminalId: terminalId }),

  selectSession: (sessionId) => {
    const { snapshot } = get();
    const sess = sessionId ? snapshot.agentSessions.find((s) => s.id === sessionId) : null;
    set({
      selectedSessionId: sessionId,
      selectedTerminalId: sess?.activeTerminalId ?? get().selectedTerminalId,
      sessionNotice: null,
    });
    if (sessionId) {
      void get().fetchSessionMessages(sessionId);
    }
  },

  clearError: () => set({ lastError: null }),
  setSessionNotice: (notice) => set({ sessionNotice: notice }),

  dispatchCommand: async <C extends FlowCommand>(
    cmd: C
  ): Promise<FlowCommandResultMap[C["type"]]> => {
    const { serverUrl } = get();
    const res = await fetch(`${serverUrl}/api/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cmd),
    });
    const payload = (await res.json()) as {
      ok: boolean;
      result?: FlowCommandResultMap[C["type"]];
      error?: string;
    };
    if (!res.ok || !payload.ok || payload.result === undefined) {
      const errMsg = payload.error || `Command ${cmd.type} failed (${res.status})`;
      set({ lastError: errMsg });
      throw new Error(errMsg);
    }
    return payload.result;
  },

  fetchSessionMessages: async (sessionId) => {
    try {
      const res = await fetch(
        `${get().serverUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`
      );
      const json = (await res.json()) as { ok: boolean; messages?: SessionMessageRecord[] };
      if (json.ok && json.messages) {
        set((state) => ({
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: json.messages!,
          },
        }));
      }
    } catch {
      // ignore transient network fetch
    }
  },

  fetchRoomMessages: async (roomId) => {
    try {
      const res = await fetch(
        `${get().serverUrl}/api/team/rooms/${encodeURIComponent(roomId)}/messages`
      );
      const json = (await res.json()) as { ok: boolean; messages?: TeamRoomMessageRecord[] };
      if (json.ok && json.messages) {
        set((state) => ({
          roomMessagesByRoom: {
            ...state.roomMessagesByRoom,
            [roomId]: json.messages!,
          },
        }));
      }
    } catch {
      // ignore
    }
  },

  switchSessionSurface: async (sessionId, targetSurface) => {
    set({ switchingSurface: true, sessionNotice: null });
    try {
      const res = await get().dispatchCommand({
        type: "session.switchSurface",
        sessionId,
        targetSurface,
      });
      if (res.terminal) {
        set({ selectedTerminalId: res.terminal.id });
      }
      if (targetSurface === "cli") {
        set({
          sessionNotice: res.resumeCommand
            ? `已无缝切换至 CLI 终端：${res.resumeCommand}`
            : "已切换至 CLI 终端",
        });
      } else {
        await get().fetchSessionMessages(sessionId);
        set({
          sessionNotice:
            res.importedCount > 0
              ? `已切回 Chat 模式，并从 CLI Transcript 自动同步了 ${res.importedCount} 条消息`
              : "已切回 Chat 模式（上下文已就绪）",
        });
      }
    } finally {
      set({ switchingSurface: false });
    }
  },

  syncSessionTranscript: async (sessionId) => {
    const res = await get().dispatchCommand({
      type: "session.syncTranscript",
      sessionId,
    });
    set((state) => ({
      messagesBySession: {
        ...state.messagesBySession,
        [sessionId]: res.messages,
      },
      sessionNotice:
        res.importedCount > 0
          ? `已从本地 Transcript 同步 ${res.importedCount} 条新消息`
          : "本地 Transcript 已是最新",
    }));
  },

  refreshDiff: async (worktreeId) => {
    const targetId = worktreeId ?? get().selectedWorktreeId;
    if (!targetId) {
      set({ activeDiff: null });
      return;
    }
    set({ diffLoading: true });
    try {
      const res = await fetch(
        `${get().serverUrl}/api/worktrees/${encodeURIComponent(targetId)}/diff`
      );
      const json = (await res.json()) as { ok: boolean; diff?: WorktreeDiffSnapshot };
      if (json.ok && json.diff) {
        set({ activeDiff: json.diff, diffLoading: false });
      } else {
        set({ diffLoading: false });
      }
    } catch {
      set({ diffLoading: false });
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
