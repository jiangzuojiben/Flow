import type { AgentProviderId, AppStateSnapshot } from "@flow/shared";
import type { PromptDraft } from "./desk";
import { openTab, removeTab, type Layout, type Tab } from "./tabs";

type Layouts = Record<string, Layout>;
type Prompts = Record<string, PromptDraft>;
type Held = { worktreeId: string; tab: Tab; prompt: PromptDraft; source: Layout };
export type HeldDrafts = Map<string, Held>;

export function retainedTabs(layouts: Layouts) {
  return new Set(Object.values(layouts).flatMap(l => [...l.closed, ...l.groups.flatMap(g => g.tabs)]).map(t => t.id));
}

// Absence alone is not deletion. In particular an older project.removed
// event without worktree IDs cannot authorize deleting an offline draft.
export function draftTargets(snapshot: AppStateSnapshot) {
  const projects = new Set(snapshot.projects.map(p => p.id));
  const worktrees = new Map(snapshot.worktrees.map(w => [w.id, w.projectId]));
  const sessions = new Map(snapshot.agentSessions.map(s => [s.id, s]));
  const rooms = new Map(snapshot.teamRooms.map(r => [r.id, r]));
  const bots = new Set(snapshot.roleBots.map(b => b.id));
  const removedWorktrees = new Set<string>();
  const deleted = new Set<string>();
  for (const { type, entityId, payload } of snapshot.recentEvents ?? []) {
    if (type === "worktree.removed" && payload?.worktreeId === entityId) removedWorktrees.add(entityId);
    if (type === "project.removed" && payload?.projectId === entityId && !projects.has(entityId) && Array.isArray(payload.worktreeIds)) {
      for (const id of payload.worktreeIds) if (typeof id === "string") removedWorktrees.add(id);
    }
    if (type === "session.deleted" && payload?.sessionId === entityId && !sessions.has(entityId)) deleted.add("session:" + entityId);
    if (type === "team.room.deleted" && payload?.roomId === entityId && !rooms.has(entityId)) deleted.add("room:" + entityId);
    if (type === "bot.deleted" && payload?.botId === entityId && !bots.has(entityId)) deleted.add("bot:" + entityId);
  }
  for (const id of worktrees.keys()) removedWorktrees.delete(id);
  for (const item of [...sessions.values(), ...rooms.values()]) removedWorktrees.delete(item.worktreeId);
  const available = (worktreeId: string, tab: Tab) => {
    const projectId = worktrees.get(worktreeId);
    if (!projectId || !projects.has(projectId)) return false;
    if (tab.kind === "draft") return !tab.botId || bots.has(tab.botId);
    if (tab.kind === "session") {
      const chat = sessions.get(tab.id);
      return chat?.worktreeId === worktreeId && chat.projectId === projectId && (!chat.botId || bots.has(chat.botId));
    }
    if (tab.kind === "room") {
      const room = rooms.get(tab.id);
      return room?.worktreeId === worktreeId && room.projectId === projectId;
    }
    return false;
  };
  const removedTab = (tab: Tab) => tab.kind === "draft" ? !!tab.botId && deleted.has("bot:" + tab.botId) :
    deleted.has(tab.kind + ":" + tab.id);
  return { available, removedTab, removedWorktrees };
}
export type DraftTargets = ReturnType<typeof draftTargets>;

function exclude(layout: Layout, skip: (tab: Tab) => boolean) {
  const omitted = new Set([...layout.closed, ...layout.groups.flatMap(g => g.tabs)].filter(skip).map(t => t.id));
  if (!omitted.size) return layout;
  let next = { ...layout, closed: layout.closed.filter(t => !omitted.has(t.id)) };
  for (const id of omitted) next = removeTab(next, id, false);
  return { ...next, groups: next.groups.map(g => g.previous && omitted.has(g.previous) ? { ...g, previous: undefined } : g) };
}

export function withoutRemoved(layouts: Layouts, targets: DraftTargets) {
  return Object.fromEntries(Object.entries(layouts)
    .filter(([id]) => !targets.removedWorktrees.has(id))
    .map(([id, layout]) => [id, exclude(layout, targets.removedTab)]));
}

// Only verified buffers may reach a composer. Keep each other draft with
// its original tab and worktree, including when the same ID appears elsewhere.
export function separateDrafts(layouts: Layouts, prompts: Prompts, targets: DraftTargets) {
  const held: HeldDrafts = new Map();
  const active = new Set<string>();
  const next = withoutRemoved(layouts, targets);
  for (const [worktreeId, layout] of Object.entries(next)) {
    for (const tab of [...layout.closed, ...layout.groups.flatMap(g => g.tabs)]) {
      if (!Object.hasOwn(prompts, tab.id)) continue;
      const prompt = prompts[tab.id];
      if (targets.available(worktreeId, tab) && layout.floating?.id !== tab.id) active.add(tab.id);
      else held.set(tab.id, { worktreeId, tab, prompt, source: layout });
    }
    if (held.size) next[worktreeId] = exclude(layout, tab => held.has(tab.id));
  }
  return { layouts: next, prompts: Object.fromEntries(Object.entries(prompts).filter(([id]) => active.has(id))), held };
}

// The temporary desk can have the same server ID under a different owner
// before a failed read is retried. Reserve the original ID for the saved
// version. Keep the new input in its own workspace without any send target.
export function separateConflicts(layouts: Layouts, prompts: Prompts, reserved: HeldDrafts, providerId: AgentProviderId) {
  if (!reserved.size) return { layouts, prompts };
  const next = { ...layouts };
  const edits = { ...prompts };
  for (const [worktreeId, layout] of Object.entries(layouts)) {
    next[worktreeId] = exclude(layout, tab => reserved.has(tab.id));
    for (const tab of [...layout.closed, ...layout.groups.flatMap(g => g.tabs)]) {
      if (!reserved.has(tab.id) || !edits[tab.id]) continue;
      const id = "draft:" + crypto.randomUUID();
      next[worktreeId] = openTab(next[worktreeId], {
        kind: "draft", id, title: "恢复期间的输入", recoveryOnly: true, providerId, policy: "plan_readonly",
      });
      edits[id] = edits[tab.id];
      delete edits[tab.id];
    }
  }
  return { layouts: next, prompts: edits };
}

// Reassemble only for storage or a fresh ownership check. Never hand an
// unverified prompt to the live tab that happens to have the same ID.
export function withHeldDrafts(layouts: Layouts, prompts: Prompts, held: HeldDrafts) {
  if (!held.size) return { layouts, prompts };
  const next: Layouts = Object.fromEntries(Object.entries(layouts).map(([id, layout]) =>
    [id, exclude(layout, tab => held.has(tab.id))]));
  const visible = retainedTabs(next);
  const all = { ...prompts };
  for (const { worktreeId, tab, prompt, source } of held.values()) {
    all[tab.id] = prompt;
    if (!Object.hasOwn(layouts, worktreeId)) {
      next[worktreeId] ??= exclude(source, t => visible.has(t.id));
      continue;
    }
    const layout = next[worktreeId];
    const group = layout.groups.length === 1 && layout.groups[0];
    const only = group && group.tabs.length === 1 && group.tabs[0];
    if (source.closed.includes(tab)) next[worktreeId] = { ...layout, closed: [...layout.closed, tab] };
    // Retire an untouched welcome tab created while the owner was missing.
    // A user-edited replacement must keep both its contents and focus.
    else if (!layout.groups.length || only && only.kind === "draft" && only.placeholder && !prompts[only.id]) {
      const origin = source.groups.find(g => g.tabs.includes(tab));
      const restored = openTab({ ...layout, groups: [] }, tab);
      next[worktreeId] = origin?.paneId
        ? { ...restored, groups: restored.groups.map((g, i) => i === 0 ? { ...g, paneId: origin.paneId } : g) }
        : restored;
    } else next[worktreeId] = { ...layout, groups: layout.groups.map((g, i) =>
      i === layout.focused ? { ...g, tabs: [...g.tabs, tab] } : g) };
  }
  return { layouts: next, prompts: all };
}
