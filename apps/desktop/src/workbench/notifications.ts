import { useEffect } from "react";
import { create } from "zustand";
import type { ConversationNotice } from "../types/desktop";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, notice, openChat, openRoom, selected, show } from "./actions";
import { isLiveNotice, noticeCollector } from "./notificationEvents";

export const useNoticeTarget = create<{ target?: ConversationNotice }>(() => ({}));
const handled = "该请求已处理或已撤回。";
const reconnecting = "正在连接，稍后将定位通知。";

export function openNotice(target: ConversationNotice) {
  const { snapshot } = flow();
  const { id, worktreeId, kind } = target;
  if (!isLiveNotice(snapshot, target)) {
    return notice(kind === "session" || kind === "room" ? "原会话或工作区已移除。" : handled);
  }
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
    if (!bridge?.onNotificationClick || !bridge.notify) return;
    const collect = noticeCollector();
    let waiting: ConversationNotice | undefined;
    let synced = false;
    let warned = false;
    const unavailable = () => {
      if (!warned) notice("无法发送系统通知，请检查系统通知设置。");
      warned = true;
    };
    const update = () => {
      const { snapshot, ready, connected } = flow();
      if (!ready || !connected) return;
      synced = true;
      const { prefs } = desk();
      for (const item of collect(snapshot, prefs)) {
        void bridge.notify(item, prefs.muteFocused).then(ok => { if (!ok) unavailable(); }, unavailable);
      }
      const { target } = useNoticeTarget.getState();
      if (target && !isLiveNotice(snapshot, target)) {
        useNoticeTarget.setState({ target: undefined });
        if (target.kind === "gate" && flow().activeNav === "inbox" ||
            "sessionId" in target && flow().activeNav === "workspace" && selected().tab?.id === target.sessionId) {
          notice(handled);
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
      if (!state.connected) synced = false;
      if (state.snapshot !== prev.snapshot) update();
    });
    const off = bridge.onNotificationClick(target => {
      // WebSocket open precedes the authoritative snapshot. Never route a
      // capability using the previous connection's cached approvals.
      if (synced) openNotice(target);
      else {
        waiting = target;
        notice(reconnecting);
      }
    });
    return () => { unsubscribe(); off(); };
  }, []);
}
