import { useLayoutEffect, useRef, useState } from "react";
import type { FlowCommandResultMap } from "@flow/shared";
import { flow } from "./actions";
import type { InspectorMemory, SearchFields } from "./inspectorMemory";

type Result = FlowCommandResultMap["files.search"];
type Pages = { result?: Result; busy: boolean; error?: string };

export function useContentResults(wtId: string, fields: SearchFields | undefined, refresh: number, saved: InspectorMemory) {
  const [pages, setPages] = useState<Pages>({ busy: false });
  const pending = useRef<AbortController | null>(null);
  const lastRefresh = useRef(refresh);

  const load = async (previous?: Result, restoreIndex = -1) => {
    if (!fields || pending.current) return;
    const controller = pending.current = new AbortController();
    const { signal } = controller;
    setPages({ result: previous, busy: true });
    try {
      // On return, recheck the disk up to the saved hit, never replay old previews.
      do {
        const force = lastRefresh.current !== refresh;
        lastRefresh.current = refresh;
        const page: Result = await flow().dispatchCommand({
          type: "files.search", worktreeId: wtId, ...fields, includePositions: true, cursor: previous?.nextCursor,
          refresh: force,
        }, signal);
        if (signal.aborted) return;
        previous = previous ? { ...page, matches: previous.matches.concat(page.matches) } : page;
        if (!page.nextCursor || !page.matches.length || previous.matches.length > restoreIndex) break;
        setPages({ result: previous, busy: true });
      } while (!signal.aborted);
      setPages({ result: previous, busy: false });
    } catch (error) {
      if (!signal.aborted) setPages({ result: previous, busy: false,
        error: error instanceof Error ? error.message : "搜索失败，请重试。" });
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  };
  const stop = () => {
    pending.current?.abort();
    pending.current = null;
  };
  useLayoutEffect(() => {
    setPages({ busy: !!fields });
    if (!fields) return;
    const timer = setTimeout(() => void load(undefined, saved.active?.index), 300);
    return () => { clearTimeout(timer); stop(); };
  }, [wtId, fields, refresh, saved]);
  return { ...pages, more: () => void load(pages.result), cancel: () => {
    stop();
    setPages({ result: pages.result, busy: false });
  } };
}
