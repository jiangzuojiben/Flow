import { useEffect, useState } from "react";
import { flow } from "./actions";
import { useFlowStore } from "../store/useFlowStore";

export function useFiles(wtId: string | undefined, refresh = 0, includeDirectories = false) {
  const change = useFlowStore(s => wtId ? s.snapshot.recentEvents.find(e =>
    e.entityId === wtId && ["file.created", "directory.created", "file.renamed"].includes(e.type)) : undefined);
  const [state, set] = useState({ id: "", paths: [] as string[], directories: [] as string[], truncated: false, error: "" });
  useEffect(() => {
    if (!wtId) return;
    let stale = false;
    flow().dispatchCommand({ type: "files.list", worktreeId: wtId, includeDirectories }).then(res => {
      if (!stale) set({ id: wtId, ...res, directories: res.directories ?? [], error: "" });
    }).catch(e => {
      if (!stale) set({ id: wtId, paths: [], directories: [], truncated: false, error: String(e) });
    });
    return () => { stale = true; };
  }, [wtId, refresh, change?.id, includeDirectories]);
  return state.id === wtId ? { ...state, change, loading: false } :
    { paths: [] as string[], directories: [] as string[], change, loading: true, truncated: false, error: "" };
}

export { matchingFiles } from "./fileSearch";
