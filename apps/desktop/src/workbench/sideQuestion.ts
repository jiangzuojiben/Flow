import { create } from "zustand";
import { messageRevision, type AgentProviderId, type FlowCommand, type MessageQuote, type SideQuestionFrame,
  type SideQuestionScope, type SideQuestionTurn } from "@flow/shared";
import { scopedCommandPath, unsupportedContext, useFlowStore, type FlowUiState } from "../store/useFlowStore";
import type { MessageOrigin } from "./messageOrigin";

export type SideTurn = SideQuestionTurn & { author: string; providerId: AgentProviderId; scope: SideQuestionScope };
export type SideThread = {
  server: string;
  quote: MessageQuote & { origin: MessageOrigin };
  choice: { providerId: AgentProviderId; model?: string };
  scope: SideQuestionScope;
  turns: SideTurn[];
  draft: string;
};

// One renderer only. Never put these in the normal, potentially persistent
// composer buffers. A parked question owns no DOM range, stream or timer to send.
const lifetime = 30 * 60_000;
type Saved = { thread: SideThread; expires: number };
export const useSideQuestions = create<{ saved: Saved[] }>(() => ({ saved: [] }));
let expiry: ReturnType<typeof setTimeout> | undefined;
function replace(saved: Saved[]) {
  clearTimeout(expiry);
  useSideQuestions.setState({ saved });
  if (saved.length) expiry = setTimeout(() => {
    replace(saved.filter(item => item.expires > Date.now()));
  }, Math.max(0, saved.at(-1)!.expires - Date.now()));
}

export function sameSelection(a: SideThread, b: SideThread) {
  const left = a.quote.origin, right = b.quote.origin;
  return a.server === b.server && left.worktreeId === right.worktreeId && left.projectId === right.projectId &&
    left.conversationId === right.conversationId && left.messageId === right.messageId &&
    left.revision === right.revision && left.from === right.from && left.occurrence === right.occurrence &&
    a.quote.text === b.quote.text;
}

export function liveSelection(thread: SideThread, state: FlowUiState) {
  const { conversationId, projectId, worktreeId, messageId, revision } = thread.quote.origin;
  const session = state.snapshot.agentSessions.find(s => s.id === conversationId);
  if (thread.server !== state.serverUrl || session?.surface !== "chat" || session.activeTerminalId ||
      session.projectId !== projectId || session.worktreeId !== worktreeId ||
      !state.snapshot.worktrees.some(w => w.id === worktreeId && w.projectId === projectId)) return false;
  const message = state.messagesBySession[conversationId]?.find(m => m.id === messageId);
  return !!message && message.sessionId === conversationId && message.status === "completed" &&
    message.role !== "system" && messageRevision(message) === revision;
}

export function parkSideQuestion(thread: SideThread, discard = false) {
  const now = Date.now();
  const saved = useSideQuestions.getState().saved.filter(s => s.expires > now && !sameSelection(s.thread, thread));
  if (!discard && (thread.draft || thread.turns.length)) saved.unshift({ thread, expires: now + lifetime });
  replace(saved.slice(0, 12));
}

export function appendSideTurn(turns: SideTurn[], turn: SideTurn) {
  const next = [...turns, turn].slice(-16);
  let remaining = 512 * 1024;
  for (let i = next.length - 1; i >= 0; i--) {
    remaining -= next[i].question.length + next[i].answer.length;
    if (remaining < 0) return next.slice(i + 1);
  }
  return next;
}

export function sideContext(thread: SideThread) {
  const { choice, quote, scope, turns } = thread;
  const { conversationId, projectId, worktreeId, revision } = quote.origin;
  return {
    sessionId: conversationId, messageId: quote.messageId, excerpt: quote.text,
    source: { projectId, worktreeId, revision }, scope,
    providerId: choice.providerId, model: choice.model?.trim() || undefined,
    history: turns.filter(t => t.providerId === choice.providerId && t.scope === scope)
      .map(({ question, answer }) => ({ question, answer, scope })),
  };
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => replace([]));
  // A rewind or removal can arrive while the original tab is not mounted.
  useFlowStore.subscribe((state, previous) => {
    const { saved } = useSideQuestions.getState();
    if (!saved.length) return;
    if (state.serverUrl !== previous.serverUrl) return replace([]);
    if (state.snapshot === previous.snapshot && state.messagesBySession === previous.messagesBySession) return;
    const kept = saved.filter(({ thread }) => {
      const id = thread.quote.origin.conversationId;
      return state.snapshot === previous.snapshot && state.messagesBySession[id] === previous.messagesBySession[id] ||
        liveSelection(thread, state);
    });
    if (kept.length !== saved.length) replace(kept);
  });
}

// Keep the stream local to its popover. Closing it also cancels the HTTP
// request, without touching the main session's WebSocket or abort action.
export async function askSideQuestion(serverUrl: string, cmd: Extract<FlowCommand, { type: "session.sideQuestion" }>,
  signal: AbortSignal, onText: (text: string) => void) {
  const response = await fetch(serverUrl + scopedCommandPath, {
    method: "POST", signal, body: JSON.stringify(cmd),
    headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
  });
  if (response.status === 404) throw new Error(unsupportedContext);
  if (!response.ok || !response.body) throw new Error("无法启动追问，请检查本地运行时。");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error("追问中断，请重试。");
      const lines = (buffer + value).split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        const frame: SideQuestionFrame = JSON.parse(line);
        if ("error" in frame) throw new Error(frame.error);
        if ("result" in frame) return frame.result.answer;
        onText(frame.delta);
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}
