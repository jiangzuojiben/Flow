import { create } from "zustand";
import { notice, showChange } from "./actions";
import { appendContext } from "./ChatTarget";
import type { Side } from "./patchRows";
import type { Tab } from "./tabs";

export type CodeContext = { wtId: string; path: string; from: number; to: number; excerpt: string; side?: Side };
export type ReviewNote = CodeContext & { id: string; text: string };
export const locationLabel = (c: CodeContext) => c.path + ":" + c.from + (c.to > c.from ? "–" + c.to : "") +
  (c.side === "before" ? "（修改前）" : c.side === "after" ? "（修改后）" : "");
export const contextText = (c: CodeContext) => [locationLabel(c), c.excerpt].filter(Boolean).join("\n");

// Selected code never goes into preferences. A review stays scoped to its
// worktree and is handed to the composer for inspection before any model call.
export const useReviews = create<{ notes: ReviewNote[]; reveal?: string }>(() => ({ notes: [] }));
export function addNote(scope: CodeContext, text: string, id?: string) {
  useReviews.setState(s => ({ notes: id ? s.notes.map(n => n.id === id ? { ...n, text: text.trim() } : n) :
    [...s.notes, { ...scope, id: crypto.randomUUID(), text: text.trim() }] }));
  showChange(scope.wtId, scope.path);
}

export function removeNote(id: string) {
  useReviews.setState(s => ({ notes: s.notes.filter(note => note.id !== id) }));
}

export function draftReview(wtId: string, target?: Tab) {
  const notes = useReviews.getState().notes.filter(n => n.wtId === wtId);
  if (!notes.length) return notice("当前工作区还没有评审意见");
  const attachments = notes.map(n => ({ name: locationLabel(n), text: n.excerpt }));
  const prompt = ["请逐条检查以下评审意见，说明建议的修改和验证方法。", ...notes.map((n, i) =>
    (i + 1) + ". " + locationLabel(n) + "\n" + n.text)].join("\n\n");
  if (appendContext(wtId, { title: "代码评审", prompt, attachments }, target)) {
    useReviews.setState(s => ({ notes: s.notes.filter(n => n.wtId !== wtId) }));
  }
}
