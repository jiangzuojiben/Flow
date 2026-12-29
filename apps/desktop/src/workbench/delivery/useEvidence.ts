import { useCallback, useEffect, useRef, useState } from "react";
import { testActive, type DeliveryContext, type GithubSnapshot, type TestRecord } from "@flow/shared";
import { flow } from "../actions";
import { reason, refreshDelay, type DeliveryEntry } from "./model";
import { useTestFeed } from "./testFeed";

export function useEvidence(id: string) {
  const badge = useTestFeed(s => s.items.find(t => t.worktreeId === id));
  const [records, setRecords] = useState<TestRecord[]>([]);
  const [ctx, setContext] = useState<DeliveryContext>();
  const [error, fail] = useState("");
  const [loading, load] = useState(true);
  const [logError, setLogError] = useState("");
  const request = useRef(0);
  const logRequest = useRef(0);
  const inspect = useCallback(async () => {
    const seq = ++request.current;
    load(true);
    try {
      const next = await flow().dispatchCommand({ type: "delivery.context", worktreeId: id });
      if (request.current === seq) { setContext(next); fail(""); return next; }
    } catch (e) {
      if (request.current === seq) fail(reason(e));
    } finally {
      if (request.current === seq) load(false);
    }
  }, [id]);
  const history = useCallback(async () => {
    const seq = ++logRequest.current;
    try {
      const next = await flow().dispatchCommand({ type: "delivery.tests", worktreeId: id });
      if (logRequest.current === seq) { setRecords(next); setLogError(""); }
    } catch (e) {
      if (logRequest.current === seq) setLogError(reason(e));
    }
  }, [id]);
  useEffect(() => {
    void inspect();
    void history();
    return () => { request.current++; logRequest.current++; };
  }, [id, inspect, history]);
  const current = records[0];
  const active = testActive(current?.phase) || testActive(badge?.phase);
  useEffect(() => {
    if (badge && (current?.id !== badge.id || badge.phase !== current?.phase)) void history();
  }, [badge?.id, badge?.phase, history]);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      await history();
      if (!cancelled) timer = window.setTimeout(poll, 1050);
    };
    timer = window.setTimeout(poll, 750);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [active, history]);
  const wasActive = useRef(false);
  useEffect(() => {
    if (wasActive.current && !active) void inspect();
    wasActive.current = active;
  }, [active, inspect]);
  return { records, current, active, ctx, inspect, history, loading, error: error || logError };
}

export interface Remote {
  repo: string;
  base: string;
  revision?: string;
  data?: GithubSnapshot;
  error?: string;
  loading?: boolean;
  evidence?: string;
  paused?: boolean;
}
// The return link in an unsent analysis draft may outlive this desk. Keep
// the last view in this window only, outside both the prompt and the RPC.
const parked = new WeakMap<DeliveryEntry, Record<string, Remote>>();
export function rememberDesk(entry: DeliveryEntry, links: Record<string, Remote>) {
  const cached = Object.entries(links).filter(([, link]) => !!link.data).map(([id, link]) =>
    [id, { ...link, paused: true, loading: false }] as const);
  if (cached.length) parked.set(entry, Object.fromEntries(cached));
  return entry;
}
function evidence(id: string) {
  const badge = useTestFeed.getState().items.find(t => t.worktreeId === id);
  return badge ? badge.id + badge.phase : "";
}

// A watch is scoped to the open desk. Only manually connected branches are
// refreshed. A changed checkout or an API error freezes that row until retry.
export function useWatchlist(paused: boolean, entry?: DeliveryEntry) {
  const [links, set] = useState<Record<string, Remote>>(() => entry && parked.get(entry) || {});
  const tasks = useRef(new Map<string, symbol>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; tasks.current.clear(); };
  }, []);
  const remove = useCallback((id: string) => {
    tasks.current.delete(id);
    set(prev => { const next = { ...prev }; delete next[id]; return next; });
  }, []);
  const read = useCallback(async (id: string, repo: string, base: string, revision?: string) => {
    if (!alive.current) return;
    const seq = Symbol();
    tasks.current.set(id, seq);
    const live = () => tasks.current.get(id) === seq;
    const scope = { base, repo, revision, evidence: evidence(id) };
    set(prev => {
      const old = prev[id];
      const same = old && old.base === base && old.repo === repo && old.revision === revision;
      return { ...prev, [id]: { ...scope, loading: true, data: same ? old.data : undefined } };
    });
    try {
      if (!scope.revision) {
        const ctx = await flow().dispatchCommand({ type: "delivery.context", worktreeId: id });
        if (!live()) return;
        if (ctx.repo !== repo || ctx.tree.branch === base) throw new Error("请单独核对仓库和目标分支。");
        scope.revision = ctx.revision;
      }
      const data = await flow().dispatchCommand({ type: "delivery.github", worktreeId: id, revision: scope.revision, base });
      if (live()) set(prev => ({ ...prev, [id]: { ...scope, data } }));
    } catch (e) {
      if (live()) set(prev => ({ ...prev, [id]: { ...scope, error: reason(e), data: prev[id]?.data } }));
    } finally { if (live()) tasks.current.delete(id); }
  }, []);
  const [batch, scanning] = useState(false);
  const track = useCallback(async (ids: string[], repo: string, base: string) => {
    scanning(true);
    let index = 0;
    const run = async () => {
      while (alive.current && index < ids.length) await read(ids[index++], repo, base);
    };
    try { await Promise.all([run(), run()]); }
    finally { if (alive.current) scanning(false); }
  }, [read]);

  const badges = useTestFeed(s => s.items);
  useEffect(() => {
    if (paused || batch || !Object.keys(links).length) return;
    // Schedule the nearest deadline, at most once for each observed result.
    // A second timer tick must not race React applying a rate-limit error.
    let timer: number | undefined;
    const started = new Set<string>();
    const refresh = () => {
      window.clearTimeout(timer);
      if (document.visibilityState === "hidden") return;
      let next = Infinity;
      for (const [id, link] of Object.entries(links)) {
        if (tasks.current.size >= 2) break;
        if (!link.data || link.paused || link.loading || link.error || tasks.current.has(id) || started.has(id)) continue;
        const delay = refreshDelay(link.data);
        if (testActive(badges.find(t => t.worktreeId === id)?.phase)) continue;
        const remaining = link.evidence !== evidence(id) ? 0 : delay ? link.data.fetchedAt + delay - Date.now() : Infinity;
        if (remaining <= 0) {
          started.add(id);
          void read(id, link.repo, link.base, link.revision);
        } else next = Math.min(next, remaining);
      }
      if (Number.isFinite(next)) timer = window.setTimeout(refresh, next);
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [read, links, badges, paused, batch]);
  return { links, read, remove, track, batch };
}
export type Watchlist = ReturnType<typeof useWatchlist>;
