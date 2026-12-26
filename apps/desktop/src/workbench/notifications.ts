import { useEffect, useLayoutEffect, useRef } from "react";
import { create } from "zustand";
import type { ConversationNotice } from "../types/desktop";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, notice, openChat, openRoom, selected, show, useOverlay } from "./actions";
import { isLiveNotice, noticeCollector } from "./notificationEvents";
import { retainPendingDrafts } from "./pendingDrafts";

type Editor = { title: string; busy: boolean; discard?: () => void };
type Confirmation = { target: ConversationNotice; editor: Editor };
export const useNoticeTarget = create<{
  target?: ConversationNotice;
  editor?: Editor;
  confirmation?: Confirmation;
  synced: boolean;
}>(() => ({ synced: false }));
const reconnecting = "正在连接，稍后将定位通知。";

// A confirmation belongs to one mounted editor. Never transfer consent to
// another form, or replace the form with the confirmation in useOverlay.
export function useNoticeEditor(title: string | undefined, busy: boolean, discard?: () => void) {
  const overlay = useOverlay(s => s.overlay);
  const latest = useRef(discard);
  useLayoutEffect(() => { latest.current = discard; });
  useLayoutEffect(() => {
    if (!title) return;
    const editor = { title, busy, discard: () => latest.current?.() };
    useNoticeTarget.setState({ editor, confirmation: undefined });
    return () => {
      if (useNoticeTarget.getState().editor === editor) {
        useNoticeTarget.setState({ editor: undefined, confirmation: undefined });
      }
    };
  }, [title, overlay, busy]);
}

export function expiredNotice(target: ConversationNotice) {
  return target.kind === "session" || target.kind === "room" ? "原会话或工作区已移除。" : "该请求已处理或已撤回。";
}

export function openNotice(target: ConversationNotice, confirmed?: Confirmation) {
  const { snapshot, connected } = flow();
  const { synced, confirmation, editor } = useNoticeTarget.getState();
  if (!synced || !connected || confirmation !== confirmed) return;
  if (confirmed && (confirmed.editor !== editor || confirmed.target !== target)) return;
  const { id, worktreeId, kind } = target;
  if (!isLiveNotice(snapshot, target)) return notice(expiredNotice(target));
  if (editor?.busy) return notice("当前操作尚未完成，请稍后查看通知。");
  if (editor && !confirmed) {
    useNoticeTarget.setState({ confirmation: { editor, target } });
    return;
  }
  if (confirmed) {
    useNoticeTarget.setState({ confirmation: undefined });
    confirmed.editor.discard?.();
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
    const collect = noticeCollector();
    let waiting: ConversationNotice | undefined;
    let warned = false;
    const unavailable = () => {
      if (!warned) notice("无法发送系统通知，请检查系统通知设置。");
      warned = true;
    };
    const update = () => {
      const { snapshot, ready, connected } = flow();
      if (!ready || !connected) return;
      retainPendingDrafts(snapshot);
      if (!useNoticeTarget.getState().synced) useNoticeTarget.setState({ synced: true });
      if (bridge?.notify) {
        const { prefs } = desk();
        for (const item of collect(snapshot, prefs)) {
          void bridge.notify(item, prefs.muteFocused).then(ok => { if (!ok) unavailable(); }, unavailable);
        }
      }
      const { target } = useNoticeTarget.getState();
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
      if (!state.connected && prev.connected) useNoticeTarget.setState({ synced: false });
      if (state.snapshot !== prev.snapshot) update();
    });
    const off = bridge?.onNotificationClick?.(target => {
      // WebSocket open precedes the authoritative snapshot. Never route a
      // capability using the previous connection's cached approvals.
      const { confirmation, synced } = useNoticeTarget.getState();
      if (confirmation) return;
      if (synced) openNotice(target);
      else {
        waiting = target;
        notice(reconnecting);
      }
    });
    return () => { unsubscribe(); off?.(); };
  }, []);
}
