import { useLayoutEffect, useRef, useState } from "react";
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

  const open = async (path: string, success: () => void) => {
    if (!id || !wt) return;
    cancel();
    const controller = pending.current = new AbortController();
    const { signal } = controller;
    const { serverUrl, dispatchCommand } = useFlowStore.getState();
    const current = () => {
      const state = useFlowStore.getState();
      const active = state.snapshot.worktrees.find(w => w.id === state.selectedWorktreeId);
      return !signal.aborted && state.serverUrl === serverUrl && active?.id === id &&
        active.path === wt.path && active.branch === wt.branch;
    };
    set({ path });
    try {
      await dispatchCommand({ type: "files.checkOpen", worktreeId: id, path }, signal);
    } catch (error) {
      if (current()) set({ path, error: readError(error), retry: () => void open(path, success) });
      return;
    }
    if (current()) success();
  };
  return { open, status, reset };
}
