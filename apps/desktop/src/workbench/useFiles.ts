import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { fileCandidates, workspaceFileQuery } from "@flow/shared";
import { useShallow } from "zustand/react/shallow";
import { useFlowStore } from "../store/useFlowStore";
import { fileCache } from "./fileCache";
import { useDesk } from "./desk";
import { recentFilePaths } from "./fileSearch";

const empty: string[] = [];
const idle = { paths: empty, directories: empty, loading: false, truncated: false, error: "" };
const noop = () => {};
const subscribe = () => noop;
const snapshot = () => idle;

export function useFiles(wtId: string | undefined, refresh = 0) {
  const change = useFlowStore(s => wtId ? s.snapshot.recentEvents.find(e =>
    e.entityId === wtId && ["file.created", "directory.created", "file.renamed"].includes(e.type)) : undefined);
  const wt = useFlowStore(s => wtId ? s.snapshot.worktrees.find(w => w.id === wtId) : undefined);
  const server = useFlowStore(s => s.serverUrl);
  const key = JSON.stringify([server, wtId, wt?.path, wt?.branch, wt?.baseCommit]);
  const cache = wtId && wt ? fileCache(wtId, key, (force, signal) =>
    useFlowStore.getState().dispatchCommand({ type: "files.list", worktreeId: wtId, includeDirectories: true,
      indexed: true, refresh: force }, signal)) : undefined;
  const state = useSyncExternalStore(cache?.subscribe ?? subscribe, cache?.snapshot ?? snapshot);
  const last = useRef(refresh);
  useEffect(() => {
    if (last.current !== refresh) cache?.refresh();
    last.current = refresh;
  }, [refresh, cache]);
  return { ...state, change, refresh: cache?.refresh ?? noop, root: wt?.path, listing: state };
}

type Result = { paths: string[]; error: string; truncated: boolean };
// A new listing (including refresh and reconnect) drops all its query results.
// A hit is only a suggestion: opening still checks the file on disk.
const results = new WeakMap<object, Map<string, Result>>();

export function useFileMatches(id: string | undefined, query: string, mode?: "mention" | "markdown") {
  const { paths, root, listing, truncated, loading, error, refresh } = useFiles(id);
  const recent = useDesk(useShallow(s => id ? recentFilePaths(s.layouts[id]).slice(0, 100) : empty));
  const mention = mode === "mention";
  const markdown = mode === "markdown";
  const request = useMemo(() => {
    if (!id || !root || loading || error || !truncated || query.length > 2048) return;
    if (query.trim() && !workspaceFileQuery(query, root, paths)) return;
    return { type: "files.find" as const, worktreeId: id, query, recent, mention, markdown };
  }, [id, listing, root, paths, truncated, loading, error, query, recent, mention, markdown]);
  const cacheKey = request && JSON.stringify(request);
  const cached = cacheKey ? results.get(listing)?.get(cacheKey) : undefined;
  const [response, set] = useState<{ request: typeof request; result: Result }>();
  useEffect(() => {
    if (!request || !cacheKey || cached) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      useFlowStore.getState().dispatchCommand(request, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        const value = { ...result, error: "" };
        const cache = results.get(listing) ?? new Map<string, Result>();
        if (cache.size >= 32) cache.delete(cache.keys().next().value!);
        cache.set(cacheKey, value);
        results.set(listing, cache);
        set({ request, result: value });
      }).catch(error => {
        if (!controller.signal.aborted) set({ request, result: { paths: [], truncated: true, error: String(error) } });
      });
    }, /[\\/][^/\\]*\.\w+/.test(request.query) ? 0 : 55);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [request, listing, cacheKey, cached]);

  const local = useMemo(() => request || loading || !root || query.length > 2048 ? empty :
    fileCandidates(paths, query, root, recent, markdown, mention, mention ? 10 : 100),
  [request, loading, root, paths, query, recent, markdown, mention]);
  const remote = cached ?? (request && response?.request === request ? response.result : undefined);
  const matches = request ? remote?.paths ?? empty : local;
  const target = root ? workspaceFileQuery(query, root, matches) : undefined;
  return { paths: matches, target, recent, refresh, loading: loading || !!request && !remote,
    error: remote?.error || error, truncated: remote?.truncated ?? false };
}
