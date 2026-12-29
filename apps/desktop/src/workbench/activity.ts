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

type Activity = { lastSeq?: number; unread: string[] };

export function collectActivity(previous: Activity, snapshot: AppStateSnapshot, visibleId?: string): Activity {
  const latest = snapshot.recentEvents[0]?.seq ?? 0;
  if (latest === previous.lastSeq) return previous;
  const live = new Set([...snapshot.agentSessions, ...snapshot.teamRooms].map(s => s.id));
  const unread = new Set(previous.unread.filter(id => live.has(id)));
  if (previous.lastSeq !== undefined && latest > previous.lastSeq) {
    for (const event of [...snapshot.recentEvents].reverse()) {
      if (event.seq <= previous.lastSeq || !completionKinds.has(event.type) ||
          event.entityId === visibleId || !live.has(event.entityId)) continue;
      unread.delete(event.entityId);
      unread.add(event.entityId);
    }
  }
  return { lastSeq: latest, unread: [...unread] };
}

export const useActivity = create<Activity>()(persist<Activity>(() => ({ unread: [] }), {
  name: "flow.activity.v1",
}));

export function markRead(id?: string) {
  const state = useActivity.getState();
  if (!state.unread.length || id && !state.unread.includes(id)) return;
  useActivity.setState({ unread: id ? state.unread.filter(item => item !== id) : [] });
}

export function markSessionsRead(ids: string[]) {
  const selected = new Set(ids);
  useActivity.setState(s => ({ unread: s.unread.filter(id => !selected.has(id)) }));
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
