import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { workspaceFileQuery, type AppStateSnapshot, type WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { botForWorktree, useBuffers, useDesk } from "./desk";
import { useDraftStatus } from "./promptDrafts";
import { tabName, type Layout, type Tab } from "./tabs";

const historyLimit = 80;
const displayLimit = 5;
type Visit = { owner: string; worktreeId: string; id: string; kind: Tab["kind"]; path?: string };
const Visits = createContext<Visit[]>([]);

function owner(server: string, wt: WorktreeRecord) {
  return JSON.stringify([server, wt.projectId, wt.path, wt.branch, wt.createdAt]);
}

function focusedId(layout?: Layout) {
  return layout?.floating?.visible ? layout.floating.id : layout?.groups[layout.focused]?.active;
}

function findOpenTab(layout: Layout | undefined, id: string): Tab | undefined {
  if (layout?.floating?.id === id) return { kind: "terminal", id };
  for (const group of layout?.groups ?? []) {
    const tab = group.tabs.find(t => t.id === id);
    if (tab) return tab;
  }
}

// Observe committed focus. A single jump can both select a worktree and change its active tab.
// Keep identities only, never draft text, titles or timestamps from background messages.
export function SearchVisits({ children }: { children: ReactNode }) {
  const [visits, setVisits] = useState<Visit[]>([]);
  const server = useFlowStore(s => s.serverUrl);
  const worktreeId = useFlowStore(s => s.activeNav === "workspace" ? s.selectedWorktreeId : null);
  const id = useDesk(s => worktreeId ? focusedId(s.layouts[worktreeId]) : undefined);
  useLayoutEffect(() => {
    if (!worktreeId || !id) return;
    const wt = useFlowStore.getState().snapshot.worktrees.find(w => w.id === worktreeId);
    const layout = useDesk.getState().layouts[worktreeId];
    const tab = findOpenTab(layout, id);
    if (!wt || !tab) return;
    const source = owner(server, wt);
    const record = (t: Tab): Visit => ({
      worktreeId, id: t.id, kind: t.kind, owner: source, path: t.kind === "file" ? t.path : undefined,
    });
    setVisits(previous => {
      const next = record(tab);
      if (previous.length) return [next, ...previous.filter(v => v.worktreeId !== worktreeId || v.id !== id)].slice(0, historyLimit);
      // On launch only use the pane's actual visits. Reconciliation can also add unvisited tabs.
      const group = layout.groups[layout.focused];
      const recent = new Set(group?.recent ?? (group?.previous ? [group.previous] : []));
      recent.delete(id);
      const initial = [next];
      for (const key of recent) {
        const prior = group.tabs.find(t => t.id === key);
        if (prior) initial.push(record(prior));
        if (initial.length === historyLimit) break;
      }
      return initial;
    });
  }, [server, worktreeId, id]);
  return <Visits.Provider value={visits}>{children}</Visits.Provider>;
}

export function searchTabKey(worktreeId: string, kind: Tab["kind"], id: string) {
  return JSON.stringify([worktreeId, kind, id]);
}

function resolveVisit(visit: Visit, server: string, snap: AppStateSnapshot, layout: Layout | undefined,
  prompts: Record<string, unknown>, isolated: Set<string>) {
  const { worktreeId, id } = visit;
  const wt = snap.worktrees.find(w => w.id === worktreeId);
  if (!wt || wt.status === "archived" || owner(server, wt) !== visit.owner ||
      !snap.projects.some(p => p.id === wt.projectId) || isolated.has(id)) return;
  const tab = findOpenTab(layout, id);
  if (!tab || tab.kind !== visit.kind) return;
  let cli = false;
  switch (tab.kind) {
    case "draft":
      if (tab.recoveryOnly || !prompts[id] || tab.botId && !botForWorktree(snap, worktreeId, tab.botId)) return;
      break;
    case "session": {
      const session = snap.agentSessions.find(s => s.id === id && s.worktreeId === worktreeId && s.projectId === wt.projectId);
      if (!session || session.botId && !botForWorktree(snap, worktreeId, session.botId)) return;
      cli = session.surface === "cli";
      break;
    }
    case "room":
      if (!snap.teamRooms.some(r => r.id === id && r.worktreeId === worktreeId && r.projectId === wt.projectId)) return;
      break;
    case "terminal":
      if (tab.detached || !snap.terminals.some(t => t.id === id && t.worktreeId === worktreeId &&
        !t.linkedAgentSessionId && t.status === "running")) return;
      break;
    case "file":
      if (tab.path !== visit.path || workspaceFileQuery(tab.path, wt.path, [tab.path])?.path !== tab.path) return;
      break;
    default: return;
  }
  return { visit, wt, tab, cli, label: tabName(tab, snap), key: searchTabKey(worktreeId, tab.kind, id) };
}

export function useSearchRecents(inRange?: ReadonlyMap<string, WorktreeRecord>) {
  const visits = useContext(Visits);
  const snap = useFlowStore(s => inRange && s.socketSnapshot);
  const server = useFlowStore(s => s.serverUrl);
  const active = useFlowStore(s => s.activeNav === "workspace" ? s.selectedWorktreeId : null);
  const layouts = useDesk(s => inRange && s.layouts);
  const prompts = useBuffers(s => inRange && s.prompts);
  const isolated = useDraftStatus(s => inRange && s.isolated);
  const rows: NonNullable<ReturnType<typeof resolveVisit>>[] = [];
  const excluded = new Set<string>();
  if (!inRange || !snap || !layouts || !prompts || !isolated) return { rows, excluded };
  // On the empty All page, don't repeat the current tab, closed tabs or promoted results below the group.
  for (const worktreeId of inRange.keys()) {
    const layout = layouts[worktreeId];
    if (!layout) continue;
    const current = worktreeId === active && focusedId(layout);
    const tab = current && findOpenTab(layout, current);
    if (tab) excluded.add(searchTabKey(worktreeId, tab.kind, tab.id));
    for (const closed of layout.closed) excluded.add(searchTabKey(worktreeId, closed.kind, closed.id));
  }
  for (const visit of visits) {
    const { worktreeId, kind, id } = visit;
    if (!inRange.has(worktreeId) || excluded.has(searchTabKey(worktreeId, kind, id))) continue;
    const target = resolveVisit(visit, server, snap, layouts[worktreeId], prompts, isolated);
    if (!target) continue;
    rows.push(target);
    excluded.add(target.key);
    if (rows.length === displayLimit) break;
  }
  return { rows, excluded };
}

// A file preflight can outlive its tab. Never recreate a closed tab from a rendered result.
export function openSearchVisit(visit: Visit) {
  const { serverUrl, socketSnapshot } = useFlowStore.getState();
  if (!socketSnapshot) return false;
  const { worktreeId } = visit;
  const target = resolveVisit(visit, serverUrl, socketSnapshot, useDesk.getState().layouts[worktreeId],
    useBuffers.getState().prompts, useDraftStatus.getState().isolated);
  if (!target) return false;
  useFlowStore.getState().selectWorktree(worktreeId);
  useDesk.getState().open(worktreeId, target.tab);
  return true;
}
