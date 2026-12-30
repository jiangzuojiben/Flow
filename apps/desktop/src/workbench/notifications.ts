import { useEffect, useLayoutEffect, useRef } from "react";
import { create } from "zustand";
import type { AppStateSnapshot, DispatchSummary } from "@flow/shared";
import { navigateDispatch } from "../components/teamwork/dispatchDesk";
import type { ConversationNotice } from "../types/desktop";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, notice, openChat, openRoom, selected, show, useOverlay } from "./actions";
import { openActivitySidebar } from "./activity";
import { useBuffers } from "./desk";
import { isLiveNotice, noticeCollector } from "./notificationEvents";
import { retainPendingDrafts } from "./pendingDrafts";
import { collectSessionActivity, type SessionActivity } from "./sessionActivity";

type Editor = { title: string; busy: boolean; discard?: () => void; retainedIn?: string };
// Local drafts are navigation targets only, never system notifications.
type DraftTarget = { kind: "draft"; id: string; worktreeId: string };
type Destination = ConversationNotice | DraftTarget;
type Confirmation = { target: Destination; registered: Editor[]; editors: Editor[]; expired?: boolean; fromList: boolean };
export const useNoticeTarget = create<{
  activity?: SessionActivity;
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

function findDraft({ id, worktreeId }: DraftTarget) {
  const layout = desk().layouts[worktreeId];
  if (!layout || !useBuffers.getState().prompts[id]) return;
  return [...layout.groups.flatMap(g => g.tabs), ...layout.closed].find(t => t.id === id && t.kind === "draft" && !t.recoveryOnly);
}

export function isLiveDestination(snapshot: AppStateSnapshot, target: Destination) {
  if (target.kind !== "draft") return isLiveNotice(snapshot, target);
  return snapshot.worktrees.some(w => w.id === target.worktreeId) && !!findDraft(target);
}

export function expiredNotice(target: Destination) {
  if (target.kind === "draft") return "该草稿已发送或移除。";
  if (target.kind === "dispatch") return "分派已移出最近记录，请到项目的任务分派中查看。";
  return target.kind === "session" || target.kind === "room" ? "原会话或工作区已移除。" : "该请求已处理或已撤回。";
}

export function openFromList(target: Destination) {
  openNotice(target, undefined, true);
}

export function openDispatch(run?: DispatchSummary) {
  const editors = useNoticeTarget.getState().editors;
  if (editors.some(e => e.busy)) return notice("当前操作尚未完成，请稍后再试。");
  if (!editors.length) return navigateDispatch(run);
  show({ type: "confirm", title: "前往任务分派？", accept: "继续前往",
    message: editors.map(e => e.title).join("、") + " 还有未保存的编辑，离开可能会丢失这些内容。", run: () => navigateDispatch(run) });
}

export function openNotice(target: Destination, confirmed?: Confirmation, fromList = false) {
  const { socketSnapshot: snapshot } = flow();
  const { confirmation, editors: registered } = useNoticeTarget.getState();
  if (!snapshot || confirmation !== confirmed) return;
  if (confirmed && (confirmed.expired || confirmed.registered !== registered || confirmed.target !== target)) return;
  const { id, worktreeId, kind } = target;
  if (!isLiveDestination(snapshot, target)) return notice(expiredNotice(target));
  // Browser tabs stay mounted when switching chats within their workspace.
  // Opening the inbox or switching workspaces unmounts the whole pane.
  const editors = registered.filter(e => kind === "gate" || kind === "dispatch" || e.retainedIn !== worktreeId);
  if (editors.some(e => e.busy)) return notice("当前操作尚未完成，请稍后再试。");
  if (editors.length && !confirmed) {
    useNoticeTarget.setState({ confirmation: { registered, editors, target, fromList } });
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
    openActivitySidebar();
  } else if (kind === "dispatch") {
    navigateDispatch(snapshot.dispatches!.find(r => r.id === id)!, true);
  } else if (kind === "room") {
    openRoom(snapshot.teamRooms.find(r => r.id === id)!);
  } else if (kind === "draft") {
    const tab = findDraft(target);
    if (!tab) return notice(expiredNotice(target));
    flow().selectWorktree(worktreeId);
    desk().open(worktreeId, tab);
  } else {
    openChat(worktreeId, "sessionId" in target ? target.sessionId : id);
  }
  useNoticeTarget.setState({ target: kind === "gate" || kind === "approval" || kind === "question" ? target : undefined });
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
      useNoticeTarget.setState(s => ({ activity: collectSessionActivity(s.activity, snapshot) }));
      if (bridge?.notify) {
        const { prefs } = desk();
        for (const item of collect(snapshot, prefs)) {
          void bridge.notify(item, prefs.muteFocused).then(ok => { if (!ok) unavailable(); }, unavailable);
        }
      }
      const { target, confirmation } = useNoticeTarget.getState();
      if (confirmation && !confirmation.expired && !isLiveDestination(snapshot, confirmation.target)) {
        useNoticeTarget.setState({ confirmation: { ...confirmation, expired: true } });
      }
      if (target && !isLiveNotice(snapshot, target)) {
        useNoticeTarget.setState({ target: undefined });
        if (target.kind === "gate" && (flow().activeNav === "inbox" || desk().prefs.sidebarBody === "activity") ||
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
