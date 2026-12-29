import { useEffect, useMemo, useRef, useState } from "react";
import type { FlowCommandResultMap } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";

type Page = FlowCommandResultMap["messages.search"];
export type SearchResume = {
  server: string; conversationId: string; page: Page; key: string; scroll: number;
};

const empty: Page = { matches: [] };

export function useMessageMatches(query: string, projectId?: string, worktreeId?: string, resume?: SearchResume) {
  const server = useFlowStore(s => s.serverUrl);
  const request = useMemo(() => ({ type: "messages.search" as const, query, projectId, worktreeId }),
    [query, projectId, worktreeId, server]);
  const restored = useRef(resume?.server === server ? request : undefined);
  const [state, set] = useState(() => ({
    request, page: restored.current ? resume!.page : empty, loading: !!query && !restored.current, error: "",
  }));
  const pending = useRef<AbortController>(undefined);
  const current = state.request === request;
  const page = current ? state.page : empty;

  const load = (previous: Page) => {
    if (pending.current || !query) return;
    const controller = pending.current = new AbortController();
    set({ request, page: previous, loading: true, error: "" });
    useFlowStore.getState().dispatchCommand({ ...request, cursor: previous.nextCursor }, controller.signal)
      .then(({ matches, nextCursor }) => {
        if (controller.signal.aborted) return;
        const page = { matches: previous.matches.concat(matches), nextCursor };
        set({ request, page, error: "", loading: false });
      }).catch(() => {
        if (!controller.signal.aborted) set({ request, page: previous, error: "暂时无法查询历史消息", loading: false });
      }).finally(() => { if (pending.current === controller) pending.current = undefined; });
  };
  useEffect(() => {
    const timer = query && restored.current !== request ? setTimeout(() => load(empty), 160) : undefined;
    return () => {
      clearTimeout(timer);
      pending.current?.abort();
      pending.current = undefined;
    };
  }, [request]);
  return { page, server, error: current ? state.error : "", loading: !!query && (!current || state.loading),
    more: () => load(page) };
}
