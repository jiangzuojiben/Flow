import { useLayoutEffect, useRef, useState } from "react";
import type { WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { readError } from "./editorFile";

// Preflight only. Editor owns its disk version, undo history and unsaved draft.
export function useFileOpen(id: string | undefined, query: string, scope?: string) {
  const wt = useFlowStore(s => s.snapshot.worktrees.find(w => w.id === id));
  const pending = useRef<AbortController>(undefined);
  const [status, set] = useState<{ path: string; error?: string; retry?: () => void }>();
  const cancel = () => {
    pending.current?.abort();
    pending.current = undefined;
  };
  const reset = () => { cancel(); set(undefined); };
  useLayoutEffect(() => {
    reset();
    return cancel;
  }, [id, query, scope, wt?.path, wt?.branch]);

  const open = async (path: string, success: () => void, recentTree?: WorktreeRecord) => {
    const target = recentTree ?? wt;
    if (!target) return;
    cancel();
    const controller = pending.current = new AbortController();
    const { signal } = controller;
    const { serverUrl, dispatchCommand, selectedWorktreeId } = useFlowStore.getState();
    // A recent tab can belong to another checkout. Stay in the source until the check succeeds.
    const origin = recentTree ? selectedWorktreeId : id;
    const current = () => {
      const state = useFlowStore.getState();
      const tree = state.snapshot.worktrees.find(w => w.id === target.id);
      return !signal.aborted && state.serverUrl === serverUrl && state.selectedWorktreeId === origin &&
        tree && tree.projectId === target.projectId && tree.path === target.path && tree.branch === target.branch;
    };
    set({ path });
    try {
      await dispatchCommand({ type: "files.checkOpen", worktreeId: target.id, path }, signal);
    } catch (error) {
      if (current()) set({ path, error: readError(error), retry: () => void open(path, success, recentTree) });
      return;
    }
    if (current()) success();
  };
  return { open, status, reset };
}
