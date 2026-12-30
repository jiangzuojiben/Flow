import { useEffect, useLayoutEffect, useRef } from "react";
import { create } from "zustand";
import type { AgentApproval, AppStateSnapshot, DispatchSummary } from "@flow/shared";
import { navigateDispatch } from "../components/teamwork/dispatchDesk";
import type { ConversationNotice } from "../types/desktop";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, notice, openChat, openRoom, selected, show, useOverlay } from "./actions";
import { openActivitySidebar } from "./activity";
import { useBuffers } from "./desk";
import { isLiveNotice, noticeCollector } from "./notificationEvents";
import { requestKey, retainPendingDrafts } from "./pendingDrafts";
import { collectSessionActivity, type ReplyState, type SessionActivity } from "./sessionActivity";
import { decisionLogKey, decisionSummary, recordDecision, retainDecisionLogs, type AgentReply } from "./decisionLog";

type Editor = { title: string; busy: boolean; discard?: () => void; retainedIn?: string };
// Local drafts are navigation targets only, never system notifications.
type DraftTarget = { kind: "draft"; id: string; worktreeId: string };
type Destination = ConversationNotice | DraftTarget;
type Confirmation = { target: Destination; registered: Editor[]; editors: Editor[]; expired?: boolean; fromList: boolean };
export const useNoticeTarget = create<{
  activity?: SessionActivity;
  replies: Map<string, ReplyState>;
  target?: ConversationNotice;
  editors: Editor[];
  confirmation?: Confirmation;
}>(() => ({ editors: [], replies: new Map() }));
const reconnecting = "正在连接，稍后将定位通知。";

function reconcileReplies(snapshot: AppStateSnapshot, replies: Map<string, ReplyState>) {
  const activity = collectSessionActivity(useNoticeTarget.getState().activity, snapshot, Date.now(), replies);
  if (!replies.size) return { activity, replies };
  const live = new Set(snapshot.agentApprovals?.map(requestKey));
  return { activity, replies: new Map([...replies].filter(([id, state]) => state === "正在核对" || live.has(id))) };
}

export function liveRequestSession(snapshot: AppStateSnapshot | undefined, request: AgentApproval) {
  const { id, sessionId } = request;
  const session = snapshot?.agentSessions.find(s => s.id === sessionId);
  if (snapshot && session && isLiveNotice(snapshot, {
    kind: request.questions ? "question" : "approval", id, sessionId, worktreeId: session.worktreeId,
  })) return session;
}

// Register before dispatch. A request disappearing from the socket alone
// neither proves nor disproves that this window's response was accepted.
export async function submitAgentReply(request: AgentApproval, reply: AgentReply) {
  const { id, sessionId } = request;
  const key = requestKey(request);
  const { replies } = useNoticeTarget.getState();
  const prior = replies.get(key);
  if (prior && prior !== "结果未核实") return false;
  const { serverUrl, socketSnapshot } = flow();
  const session = liveRequestSession(socketSnapshot, request);
  if (!session) return false;
  useNoticeTarget.setState({ replies: new Map(replies).set(key, "正在核对") });
  let resolved: boolean | undefined;
  try {
    const signal = AbortSignal.timeout(12_000);
    const result = Array.isArray(reply)
      ? await flow().dispatchCommand({ type: "agents.answer", id, answers: reply.map(({ selected, other }) =>
        [...new Set([...selected, other.trim()].filter(Boolean))]) }, signal)
      : await flow().dispatchCommand({ type: "agents.respond", id, optionId: reply }, signal);
    resolved = result.resolved;
  } catch { /* Keep an unconfirmed answer editable if the request is still live. */ }
  const state = resolved === true ? "已处理" : resolved === false ? "已失效" : "结果未核实";
  const current = flow();
  const next = new Map(useNoticeTarget.getState().replies).set(key, state);
  useNoticeTarget.setState(reconcileReplies(current.socketSnapshot ?? current.snapshot, next));
  if (current.serverUrl === serverUrl && current.snapshot.agentSessions.some(s =>
    s.id === sessionId && s.projectId === session.projectId && s.worktreeId === session.worktreeId)) {
    // Capture the original reply. A queued follow-up can already be running when the RPC returns.
    recordDecision(decisionLogKey(serverUrl, session), decisionSummary(request, reply, resolved, session.turn?.id));
    const target = useNoticeTarget.getState().target;
    if (!resolved && current.activeNav === "workspace" && selected().tab?.id === sessionId &&
        (!target || "sessionId" in target && requestKey(target) === key)) {
      notice(resolved === false ? "该请求已失效，未提交本次选择。" : "未能核实处理结果，请先核对请求状态。");
    }
  }
  return resolved === true;
}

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
  useNoticeTarget.setState({ target: kind === "gate" || kind === "approval" || kind === "question" ? { ...target } : undefined });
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
    const update = (previous?: AppStateSnapshot) => {
      const { socketSnapshot: snapshot } = flow();
      if (!snapshot) return;
      retainPendingDrafts(snapshot);
      if (!previous || snapshot.agentSessions.length !== previous.agentSessions.length) {
        retainDecisionLogs(flow().serverUrl, snapshot.agentSessions);
      }
      const { replies } = useNoticeTarget.getState();
      useNoticeTarget.setState(reconcileReplies(snapshot, replies));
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
        if (target.kind === "gate" && (flow().activeNav === "inbox" || desk().prefs.sidebarBody === "activity")) {
          notice(expiredNotice(target));
        } else if ("sessionId" in target && !replies.has(requestKey(target)) &&
            flow().activeNav === "workspace" && selected().tab?.id === target.sessionId) {
          // Only record the targeted prompt we actually saw disappear. A
          // snapshot alone cannot say who answered or whether it was canceled.
          const request = previous?.agentApprovals?.find(a => a.id === target.id && a.sessionId === target.sessionId);
          const session = snapshot.agentSessions.find(s => s.id === target.sessionId && s.worktreeId === target.worktreeId);
          if (session && request) recordDecision(decisionLogKey(flow().serverUrl, session), decisionSummary(request, null, "gone"));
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
      if (state.socketSnapshot !== prev.socketSnapshot) update(prev.socketSnapshot);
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
