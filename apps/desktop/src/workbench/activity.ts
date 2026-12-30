import { useEffect } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { AppStateSnapshot } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { useOverlay } from "./actions";
import { useDesk } from "./desk";
import { completionKinds } from "./notificationEvents";

// Manual reminders belong to a worktree, never to the conversation read cursor.
export function toggleFollowUp(worktreeId: string) {
  const { prefs: { followUp }, configure } = useDesk.getState();
  configure({ followUp: followUp.includes(worktreeId)
    ? followUp.filter(id => id !== worktreeId) : [...followUp, worktreeId] });
}

type Activity = { lastSeq?: number; unread: string[]; dismissed: Record<string, string> };

export function collectActivity(previous: Activity, snapshot: AppStateSnapshot, visibleId?: string): Activity {
  const latest = snapshot.recentEvents[0]?.seq ?? 0;
  if (latest === previous.lastSeq) return previous;
  const live = new Set([...snapshot.agentSessions, ...snapshot.teamRooms].map(s => s.id));
  const unread = new Set(previous.unread.filter(id => live.has(id)));
  const dismissed: Record<string, string> = {};
  for (const [id, at] of Object.entries(previous.dismissed ?? {})) {
    if (live.has(id)) dismissed[id] = at;
  }
  if (previous.lastSeq !== undefined && latest > previous.lastSeq) {
    for (const event of [...snapshot.recentEvents].reverse()) {
      if (event.seq <= previous.lastSeq || !completionKinds.has(event.type) || !live.has(event.entityId)) continue;
      delete dismissed[event.entityId];
      if (event.entityId === visibleId) continue;
      unread.delete(event.entityId);
      unread.add(event.entityId);
    }
  }
  return { lastSeq: latest, unread: [...unread], dismissed };
}

export const useActivity = create<Activity>()(persist<Activity>(() => ({ unread: [], dismissed: {} }), {
  name: "flow.activity.v1",
  merge: (persisted, current) => {
    const raw = persisted && typeof persisted === "object" ? persisted as Partial<Activity> : {};
    return {
      ...current,
      ...raw,
      unread: Array.isArray(raw.unread) ? raw.unread.filter((id): id is string => typeof id === "string") : [],
      dismissed: raw.dismissed && typeof raw.dismissed === "object" && !Array.isArray(raw.dismissed)
        ? Object.fromEntries(Object.entries(raw.dismissed).filter((e): e is [string, string] => typeof e[1] === "string"))
        : {},
    };
  },
}));

export function markRead(id?: string) {
  const state = useActivity.getState();
  if (!state.unread.length || id && !state.unread.includes(id)) return;
  useActivity.setState({ unread: id ? state.unread.filter(item => item !== id) : [] });
}

export function markUnread(ids: string | string[]) {
  const list = Array.isArray(ids) ? ids : [ids];
  if (!list.length) return;
  useActivity.setState(s => {
    const unread = new Set(s.unread);
    const dismissed = { ...(s.dismissed ?? {}) };
    for (const id of list) {
      unread.add(id);
      delete dismissed[id];
    }
    return { unread: [...unread], dismissed };
  });
}

export function markSessionsRead(ids: string[]) {
  const selected = new Set(ids);
  useActivity.setState(s => ({ unread: s.unread.filter(id => !selected.has(id)) }));
}

export function dismissActivity(items: Array<{ id: string; updatedAt: string }>) {
  if (!items.length) return;
  useActivity.setState(s => {
    const dismissed = { ...(s.dismissed ?? {}) };
    const clearIds = new Set<string>();
    for (const item of items) {
      dismissed[item.id] = item.updatedAt;
      clearIds.add(item.id);
    }
    return {
      unread: s.unread.filter(id => !clearIds.has(id)),
      dismissed,
    };
  });
}

export function openActivitySidebar() {
  useFlowStore.getState().setActiveNav("workspace");
  useDesk.getState().configure({ leftOpen: true, sidebarBody: "activity" });
}

export function openWorkspacesSidebar() {
  useFlowStore.getState().setActiveNav("workspace");
  useDesk.getState().configure({ leftOpen: true, sidebarBody: "workspaces" });
}

export function useConversationActivity() {
  const ready = useFlowStore(s => s.ready);
  const covered = useOverlay(s => !!s.overlay);
  const snapshot = useFlowStore(s => s.snapshot);
  const worktree = useFlowStore(s => s.activeNav === "workspace" ? s.selectedWorktreeId : null);
  const current = useDesk(s => {
    const layout = worktree && s.layouts[worktree];
    return layout ? layout.groups[layout.focused]?.active : undefined;
  });
  useEffect(() => {
    if (!ready) return;
    const prior = useActivity.getState();
    const next = collectActivity(prior, snapshot, !covered && document.hasFocus() ? current : undefined);
    if (prior !== next) useActivity.setState(next);
  }, [snapshot, ready, current, covered]);
  useEffect(() => {
    if (!current || covered) return;
    const read = () => markRead(current);
    read();
    window.addEventListener("focus", read);
    window.addEventListener("pointerdown", read);
    return () => {
      window.removeEventListener("focus", read);
      window.removeEventListener("pointerdown", read);
    };
  }, [current, covered]);
}
