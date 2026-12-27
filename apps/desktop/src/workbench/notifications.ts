import { useEffect, useLayoutEffect, useRef } from "react";
import { create } from "zustand";
import type { ConversationNotice } from "../types/desktop";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, notice, openChat, openRoom, selected, show, useOverlay } from "./actions";
import { isLiveNotice, noticeCollector } from "./notificationEvents";
import { retainPendingDrafts } from "./pendingDrafts";

type Editor = { title: string; busy: boolean; discard?: () => void; retainedIn?: string };
type Confirmation = { target: ConversationNotice; registered: Editor[]; editors: Editor[]; expired?: boolean };
export const useNoticeTarget = create<{
  target?: ConversationNotice;
  editors: Editor[];
  confirmation?: Confirmation;
}>(() => ({ editors: [] }));
const reconnecting = "正在连接，稍后将定位通知。";

// The chat can stay mounted across a jump. Only its own transient surfaces
// opt in, and only a validated navigation dismisses them.
const dismissals = new Set<() => void>();
export function useDismissOnNotice(active: boolean, dismiss: () => void) {
  useLayoutEffect(() => {
    if (!active) return;
    dismissals.add(dismiss);
    return () => { dismissals.delete(dismiss); };
  }, [active, dismiss]);
}

// Multiple editors can coexist, e.g. a task underneath Settings. Register
// only labels and lifetimes, never field values. Changing the set of editors
// revokes any pending consent to leave them.
export function useNoticeEditor(title: string | undefined, busy = false, discard?: () => void, retainedIn?: string) {
  const overlay = useOverlay(s => s.overlay);
  const latest = useRef(discard);
  useLayoutEffect(() => { latest.current = discard; });
  useLayoutEffect(() => {
    if (!title) return;
    const editor = { title, busy, retainedIn, discard: () => latest.current?.() };
    useNoticeTarget.setState(s => ({ editors: [...s.editors, editor], confirmation: undefined }));
    return () => {
      useNoticeTarget.setState(s => ({ editors: s.editors.filter(e => e !== editor), confirmation: undefined }));
    };
  }, [title, overlay, busy, retainedIn]);
}

export function expiredNotice(target: ConversationNotice) {
  return target.kind === "session" || target.kind === "room" ? "原会话或工作区已移除。" : "该请求已处理或已撤回。";
}

export function openNotice(target: ConversationNotice, confirmed?: Confirmation) {
  const { socketSnapshot: snapshot } = flow();
  const { confirmation, editors: registered } = useNoticeTarget.getState();
  if (!snapshot || confirmation !== confirmed) return;
  if (confirmed && (confirmed.expired || confirmed.registered !== registered || confirmed.target !== target)) return;
  const { id, worktreeId, kind } = target;
  if (!isLiveNotice(snapshot, target)) return notice(expiredNotice(target));
  // Browser tabs stay mounted when switching chats within their workspace.
  // Opening the inbox or switching workspaces unmounts the whole pane.
  const editors = registered.filter(e => kind === "gate" || e.retainedIn !== worktreeId);
  if (editors.some(e => e.busy)) return notice("当前操作尚未完成，请稍后查看通知。");
  if (editors.length && !confirmed) {
    useNoticeTarget.setState({ confirmation: { registered, editors, target } });
    return;
  }
  if (confirmed) {
    useNoticeTarget.setState({ confirmation: undefined });
    for (const editor of editors) editor.discard?.();
  }
  for (const dismiss of [...dismissals]) dismiss();
  show(null);
  if (innerWidth < 980 && desk().prefs.rightOpen) desk().configure({ rightOpen: false });
  if (kind === "gate") {
    flow().selectWorktree(worktreeId);
    const floating = desk().layouts[worktreeId]?.floating;
    if (floating?.visible) desk().update(worktreeId, l => ({ ...l, floating: { ...floating, visible: false } }));
    flow().setActiveNav("inbox");
  } else if (kind === "room") {
    openRoom(snapshot.teamRooms.find(r => r.id === id)!);
  } else {
    openChat(worktreeId, "sessionId" in target ? target.sessionId : id);
  }
  useNoticeTarget.setState({ target: kind === "session" || kind === "room" ? undefined : target });
}

export function useDesktopNotifications() {
  useEffect(() => {
    const bridge = window.flowDesktop;
    const collect = noticeCollector();
    let waiting: ConversationNotice | undefined;
    let warned = false;
    const unavailable = () => {
      if (!warned) notice("无法发送系统通知，请检查系统通知设置。");
      warned = true;
    };
    const update = () => {
      const { socketSnapshot: snapshot } = flow();
      if (!snapshot) return;
      retainPendingDrafts(snapshot);
      if (bridge?.notify) {
        const { prefs } = desk();
        for (const item of collect(snapshot, prefs)) {
          void bridge.notify(item, prefs.muteFocused).then(ok => { if (!ok) unavailable(); }, unavailable);
        }
      }
      const { target, confirmation } = useNoticeTarget.getState();
      if (confirmation && !confirmation.expired && !isLiveNotice(snapshot, confirmation.target)) {
        useNoticeTarget.setState({ confirmation: { ...confirmation, expired: true } });
      }
      if (target && !isLiveNotice(snapshot, target)) {
        useNoticeTarget.setState({ target: undefined });
        if (target.kind === "gate" && flow().activeNav === "inbox" ||
            "sessionId" in target && flow().activeNav === "workspace" && selected().tab?.id === target.sessionId) {
          notice(expiredNotice(target));
        }
      }
      if (waiting) {
        const target = waiting;
        waiting = undefined;
        if (flow().sessionNotice === reconnecting) flow().setSessionNotice(null);
        openNotice(target);
      }
    };
    update();
    const unsubscribe = useFlowStore.subscribe((state, prev) => {
      if (state.socketSnapshot !== prev.socketSnapshot) update();
    });
    const off = bridge?.onNotificationClick?.(target => {
      // WebSocket open precedes the authoritative snapshot. Never route a
      // capability using the previous connection's cached approvals.
      if (useNoticeTarget.getState().confirmation) return;
      if (flow().socketSnapshot) openNotice(target);
      else {
        waiting = target;
        notice(reconnecting);
      }
    });
    const offFailed = bridge?.onNotificationFailed?.(unavailable);
    return () => { unsubscribe(); off?.(); offFailed?.(); };
  }, []);
}
