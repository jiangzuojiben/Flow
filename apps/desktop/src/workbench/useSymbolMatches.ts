import { useEffect, useMemo, useState } from "react";
import type { WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";

type Hit = { path: string; line: number; column?: number; label: string };
const empty = { matches: [] as Hit[], truncated: false, error: "" };

export function useSymbolMatches(wt: WorktreeRecord | undefined, query: string | undefined, content: boolean) {
  const server = useFlowStore(s => s.serverUrl);
  const request = useMemo(() => wt && query ? { worktreeId: wt.id, query } : undefined,
    [wt?.id, wt?.path, wt?.branch, wt?.baseCommit, query, server, content]);
  const [state, set] = useState<typeof empty & { request: typeof request }>();
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const dispatch = useFlowStore.getState().dispatchCommand;
      try {
        const result = content ? await dispatch({ type: "files.search", ...request }, controller.signal)
          : await dispatch({ type: "files.symbols", ...request }, controller.signal);
        if (controller.signal.aborted) return;
        const matches = result.matches.map(hit => ({ path: hit.path, line: hit.line, column: hit.column,
          label: "name" in hit ? hit.name + " · " + hit.kind : hit.preview }));
        set({ request, matches, truncated: result.truncated, error: "" });
      } catch {
        if (!controller.signal.aborted) set({ ...empty, request, error: content ? "无法搜索正文" : "无法查找定义" });
      }
    }, 160);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [request, content]);
  return request && request === state?.request ? { ...state, loading: false } : { ...empty, loading: !!request };
}
