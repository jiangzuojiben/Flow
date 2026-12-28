import { useEffect } from "react";
import { create } from "zustand";
import { reviewLocation as locationLabel, type ReviewNote, type ReviewOperation, type ReviewSource } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, fail, flow, notice, showChange } from "./actions";
import { appendContext, isChatTarget } from "./ChatTarget";
import { useBuffers } from "./desk";
import { reviewContext, reviewDraftStatus } from "./reviewDraft";
import type { Tab } from "./tabs";

export type CodeContext = ReviewSource & { wtId: string };
export { locationLabel, type ReviewNote };
export const contextText = (c: CodeContext) => [locationLabel(c), c.excerpt].filter(Boolean).join("\n");

// This is only the current worktree's cache. The runtime owns durable notes.
export const useReviews = create<{ notes: ReviewNote[]; reveal?: string; failed?: string }>(() => ({ notes: [] }));
let request = 0;
async function syncNotes(wtId: string, operation: ReviewOperation) {
  const token = ++request;
  try {
    const { notes } = await flow().dispatchCommand({ type: "review.notes", worktreeId: wtId, operation });
    if (token === request && flow().selectedWorktreeId === wtId) useReviews.setState({ notes, failed: undefined });
  } catch (error) {
    if (operation.action !== "list") {
      if (error instanceof TypeError) throw new Error("无法连接本地运行时，请稍后重试。");
      throw error;
    }
    if (token === request && flow().selectedWorktreeId === wtId) useReviews.setState({ failed: wtId });
  }
}

export const refreshReviews = (wtId: string) => syncNotes(wtId, { action: "list" });

export function useReviewSync(wtId: string | null) {
  const ready = useFlowStore(s => s.ready && s.connected);
  const hasNotes = useReviews(s => s.notes.length > 0);
  const changed = useFlowStore(s => s.snapshot.recentEvents.find(event =>
    event.type === "review.changed" && event.entityId === wtId ||
    hasNotes && (event.type === "session.deleted" ||
      (event.type === "session.queue.changed" || event.type.startsWith("session.turn.")) &&
        s.snapshot.agentSessions.some(chat => chat.id === event.entityId && chat.worktreeId === wtId)))?.id);
  const running = useFlowStore(s => hasNotes && s.snapshot.agentSessions.filter(chat =>
    chat.worktreeId === wtId && chat.status === "running").map(chat => chat.id).join());
  useEffect(() => () => {
    request++;
    useReviews.setState({ notes: [], failed: undefined, reveal: undefined });
  }, [wtId]);
  useEffect(() => {
    if (wtId && ready) void refreshReviews(wtId);
  }, [wtId, ready, changed, running]);
}

export async function addNote(scope: CodeContext, text: string, id: string, edit?: ReviewNote) {
  const { wtId, ...source } = scope;
  await syncNotes(wtId, edit ? { action: "edit", id: edit.id, revision: edit.revision, text } :
    { action: "add", source, text, id });
  if (flow().selectedWorktreeId === wtId) showChange(wtId, scope.path);
}

export function removeNote({ wtId, id, revision }: ReviewNote) {
  return syncNotes(wtId, { action: "remove", id, revision });
}

export const canDraft = (n: ReviewNote) => !n.delivery || n.delivery.status === "failed" || n.delivery.status === "aborted";

export function findReviewDraft(wtId: string, notes: ReviewNote[]) {
  const layout = desk().layouts[wtId];
  if (!layout || !notes.length) return;
  const prompts = useBuffers.getState().prompts;
  return [...layout.groups.flatMap(g => g.tabs), ...layout.closed].find(tab =>
    prompts[tab.id] && isChatTarget(wtId, tab, flow().snapshot) && notes.every(note => reviewDraftStatus(prompts[tab.id], note)));
}

export function draftReview(wtId: string, target?: Tab, only?: string, source = useReviews.getState().notes) {
  const notes = source.filter(n => n.wtId === wtId && canDraft(n) && (!only || n.id === only));
  if (!notes.length) return notice("当前工作区没有可带入的评审意见");
  const tab = target ?? findReviewDraft(wtId, notes);
  const context = reviewContext(notes, tab && useBuffers.getState().prompts[tab.id]);
  try {
    if (!target && tab && desk().layouts[wtId]?.closed.some(t => t.id === tab.id)) desk().open(wtId, tab);
    if (appendContext(wtId, context, tab)) {
      notice(context.prompt || context.attachments.length ? "评审意见已带入草稿，发送成功后自动移除" : "这些意见已在草稿中");
    }
  } catch (error) { fail(error); }
}
