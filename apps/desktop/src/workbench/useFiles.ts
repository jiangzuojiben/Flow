import { useEffect, useState } from "react";
import { flow } from "./actions";
import { useFlowStore } from "../store/useFlowStore";

export function useFiles(wtId: string | undefined, refresh = 0) {
  const created = useFlowStore(s => wtId && s.snapshot.recentEvents.find(e =>
    e.entityId === wtId && e.type === "file.created")?.id);
  const [state, set] = useState({ id: "", paths: [] as string[], truncated: false, error: "" });
  useEffect(() => {
    if (!wtId) return;
    let stale = false;
    flow().dispatchCommand({ type: "files.list", worktreeId: wtId }).then(res => {
      if (!stale) set({ id: wtId, ...res, error: "" });
    }).catch(e => {
      if (!stale) set({ id: wtId, paths: [], truncated: false, error: String(e) });
    });
    return () => { stale = true; };
  }, [wtId, refresh, created]);
  return state.id === wtId ? { ...state, loading: false } :
    { paths: [] as string[], loading: true, truncated: false, error: "" };
}

export { matchingFiles } from "./fileSearch";
