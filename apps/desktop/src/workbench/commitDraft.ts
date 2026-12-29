import type { WorktreeRecord } from "@flow/shared";
import { create } from "zustand";

export const draftKey = (wt: WorktreeRecord) => "flow.commit:" + JSON.stringify([wt.projectId, wt.id, wt.path]);

// Keep the current window's copy authoritative even if browser storage is unavailable.
export const useCommitDrafts = create<Record<string, string>>(() => ({}));

export function readCommitDraft(key: string) {
  const draft = useCommitDrafts.getState()[key];
  if (draft !== undefined) return draft;
  try { return sessionStorage.getItem(key)?.slice(0, 4000) ?? ""; }
  catch { return ""; }
}

export function saveCommitDraft(key: string, text: string) {
  useCommitDrafts.setState({ [key]: text });
  try {
    if (text) sessionStorage.setItem(key, text);
    else sessionStorage.removeItem(key);
  } catch { /* The in-memory copy still survives closing the dialog. */ }
}
