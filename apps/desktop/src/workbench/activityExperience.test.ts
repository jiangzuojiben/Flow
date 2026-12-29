// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppStateSnapshot } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { useOverlay } from "./actions";
import { markRead, useActivity, useConversationActivity } from "./activity";
import { useBuffers, useDesk } from "./desk";
import { openFromList, useDesktopNotifications, useNoticeTarget } from "./notifications";
import SessionCenter from "./SessionCenter";
import { Sidebar } from "./Sidebar";
import { emptyLayout, openTab } from "./tabs";
import WorkspaceBoard from "./WorkspaceBoard";

const notify = vi.fn(async (_target: unknown) => true);
const approval = { id: "request", sessionId: "sa", title: "审核", options: [] };
const event = (seq: number, type = "session.turn.completed", entityId = "sa") => ({
  id: String(seq), seq, type, entityId, payload: {}, createdAt: new Date(Date.now() + seq).toISOString(),
});
const mock = (ids: string[]) => ({
  ...useFlowStore.getInitialState().snapshot,
  projects: ids.map(id => ({ id, name: id, repoPath: "/" + id, isGitRepo: true })),
  worktrees: ids.map(id => ({ id: "w" + id, projectId: id, name: id, path: "/" + id, branch: "main", isMainCheckout: true })),
  agentSessions: ids.map(id => ({ id: "s" + id, projectId: id, worktreeId: "w" + id, title: "同名会话",
    providerId: "mock", surface: "chat", status: "idle", updatedAt: new Date().toISOString() })),
}) as AppStateSnapshot;
function update(change: Partial<AppStateSnapshot>) {
  const snapshot = { ...useFlowStore.getState().snapshot, ...change };
  act(() => useFlowStore.setState({ snapshot, socketSnapshot: snapshot }));
}
function Listeners() {
  useDesktopNotifications();
  useConversationActivity();
  return null;
}
const click = (name: string) => fireEvent.click(screen.getByText(name));
const menu = (name: string) => fireEvent.click(screen.getByLabelText(name));
const editor = () => null;
beforeEach(() => {
  notify.mockClear();
  vi.stubGlobal("flowDesktop", { notify });
  useFlowStore.setState({ ready: true, selectedWorktreeId: "wb", refreshDiff: vi.fn(), dispatchCommand: vi.fn() });
  update(mock(["a", "b"]));
  useDesk.getState().configure({ notifyCompletion: true, notifyInput: true });
  render(createElement(Listeners));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useActivity.setState(useActivity.getInitialState(), true);
  useNoticeTarget.setState(useNoticeTarget.getInitialState(), true);
  useOverlay.setState(useOverlay.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
});

it("keeps follow-up independent of visits and unread, and mutes only ordinary notifications until expiry", () => {
  vi.useFakeTimers();
  render(createElement(Sidebar));
  menu("a 的工作区操作");
  click("稍后跟进");
  fireEvent.click(document.querySelector('[data-worktree="wa"]')!);
  act(() => markRead());
  expect(useDesk.getState().prefs.followUp).toEqual(["wa"]);
  expect(useActivity.getState().unread).toEqual([]);
  expect(notify).not.toHaveBeenCalled();
  menu("a 的工作区操作");
  click("静音普通通知 1 小时");
  fireEvent.click(document.querySelector('[data-worktree="wb"]')!);
  update({ recentEvents: [event(2, "session.turn.completed", "sb"), event(1)], agentApprovals: [approval] });
  expect(useActivity.getState().unread).toContain("sa");
  expect(notify.mock.calls.map(call => call[0])).toMatchObject([{ id: "sb" }, { id: "request" }]);
  act(() => vi.advanceTimersByTime(3_600_002));
  update({});
  expect(notify).toHaveBeenCalledTimes(2);
  update({ recentEvents: [event(3)] });
  expect(notify).toHaveBeenCalledTimes(3);
  menu("a 的工作区操作");
  click("静音普通通知 24 小时");
  menu("a 的工作区操作");
  click("恢复普通通知");
  menu("a 的工作区操作");
  click("取消稍后跟进");
  expect(useDesk.getState().prefs.followUp).toEqual([]);
  expect(useActivity.getState().unread).toContain("sa");
});

it("merges by session, orders by event time, revalidates requests and returns to the source via keyboard", () => {
  const events = [event(4), event(3, "session.turn.failed"), event(2), event(1, "session.turn.completed", "sb")];
  update({ recentEvents: events, agentApprovals: [approval] });
  render(createElement(SessionCenter, { Editor: editor }));
  click("需要我");
  const rows = () => [...document.querySelectorAll<HTMLElement>(".session-item")];
  expect(rows().map(r => r.dataset.session)).toEqual(["sa", "sb"]);
  expect(within(rows()[0]).getByText("待审批")).toBeTruthy();
  const sent = notify.mock.calls.length;
  act(() => useFlowStore.setState({ socketSnapshot: undefined }));
  expect(document.querySelector(".session-handle:disabled")).toBeTruthy();
  update({ recentEvents: [...events] });
  expect(notify).toHaveBeenCalledTimes(sent);
  update({ agentApprovals: [] });
  expect(document.querySelector(".session-handle")).toBeNull();
  expect(rows()[0].textContent).toContain("已处理或撤回");
  act(() => openFromList({ kind: "approval", id: approval.id, sessionId: "sa", worktreeId: "wa" }));
  expect(useFlowStore.getState().selectedWorktreeId).toBe("wb");
  fireEvent.change(screen.getByLabelText("按项目筛选会话"), { target: { value: "a" } });
  expect(rows()).toHaveLength(1);
  fireEvent.keyDown(screen.getByLabelText("搜索会话"), { key: "Enter" });
  expect(useFlowStore.getState().selectedWorktreeId).toBe("wa");
  expect(useDesk.getState().layouts.wa.groups[0].active).toBe("sa");
});

it("keeps hidden drafts and approval access while new projects appear", () => {
  const layout = openTab(emptyLayout(), { id: "sa", kind: "session", pinned: true });
  useDesk.setState({ layouts: { wa: layout } });
  useBuffers.getState().setPrompt("sa", { text: "保留草稿", attachments: [] });
  update({ agentApprovals: [approval] });
  render(createElement(Sidebar));
  menu("a 的项目操作");
  click("在侧栏隐藏项目");
  expect(screen.queryByLabelText("a 的项目操作")).toBeNull();
  click("1 项待处理");
  expect(useFlowStore.getState().activeNav).toBe("inbox");
  update(mock(["a", "b", "c"]));
  expect(screen.getByLabelText("b 的项目操作")).toBeTruthy();
  expect(screen.getByLabelText("c 的项目操作")).toBeTruthy();
  menu("已隐藏项目");
  click("恢复 a");
  expect(screen.getByLabelText("a 的项目操作")).toBeTruthy();
  expect(useDesk.getState().layouts.wa).toBe(layout);
  expect(useBuffers.getState().prompts.sa.text).toBe("保留草稿");
  expect(useFlowStore.getState().dispatchCommand).not.toHaveBeenCalled();
});

it("expires a canceled gate even with no new event sequence and validates split targets against the socket", () => {
  const gate = { id: "gate", projectId: "b", sourceType: "session" as const, sourceId: "sb",
    status: "needs_you" as const, title: "决策", question: "", options: [], createdAt: new Date().toISOString() };
  update({ decisionGates: [gate, { ...gate, id: "foreign", projectId: "a" }] });
  useDesk.setState({ layouts: { wb: openTab(emptyLayout(), { id: "draft:test", kind: "draft",
    policy: "plan_readonly", providerId: "mock" }) } });
  render(createElement(SessionCenter, { Editor: editor }));
  click("需要我");
  expect(screen.getByText("待决策")).toBeTruthy();
  update({ decisionGates: [{ ...gate, status: "canceled" }] });
  expect(screen.getByText("已撤回")).toBeTruthy();
  expect(document.querySelector(".session-handle")).toBeNull();
  const original = useFlowStore.getState().snapshot;
  act(() => useFlowStore.setState({ socketSnapshot: mock(["a"]) }));
  const beside = () => fireEvent.keyDown(screen.getByLabelText("搜索会话"), { key: "Enter", altKey: true });
  beside();
  expect(useDesk.getState().layouts.wb.groups).toHaveLength(1);
  update(original);
  beside();
  expect(useDesk.getState().layouts.wb.groups.map(g => g.active)).toEqual(["draft:test", "sb"]);
});

it("reconstructs a dispatch task on its own checkout without merging unrelated matching titles", () => {
  const task = { sessionId: "sa", state: "failed" as const };
  update({ dispatches: [{ projectId: "a", worktreeId: "parent", id: "run", title: "检查",
    updatedAt: new Date().toISOString(), state: "failed", revision: 4, tasks: [task, { ...task, sessionId: "sb" }] }] });
  render(createElement(SessionCenter, { Editor: editor }));
  click("需要我");
  expect(document.querySelectorAll(".session-item")).toHaveLength(1);
  expect(screen.getByText("失败")).toBeTruthy();
  update({ recentEvents: [event(1)], agentApprovals: [approval] });
  expect(document.querySelectorAll(".session-item")).toHaveLength(1);
  expect(screen.getByText("待审批")).toBeTruthy();
  update({ recentEvents: [event(2)], agentApprovals: [] });
  expect(screen.getByText("已完成")).toBeTruthy();
  update({ agentSessions: mock(["b"]).agentSessions });
  expect(document.querySelectorAll(".session-item")).toHaveLength(0);
});

it("restores board filters only when opted in, forgets text and clears expired projects", () => {
  const board = () => render(createElement(WorkspaceBoard, { Editor: editor }));
  const project = () => screen.getByLabelText("看板项目") as HTMLSelectElement;
  const search = () => screen.getByLabelText("搜索看板") as HTMLInputElement;
  const first = board();
  fireEvent.change(project(), { target: { value: "a" } });
  first.unmount();
  const second = board();
  expect(project().value).toBe("");
  fireEvent.change(project(), { target: { value: "b" } });
  click("未读");
  fireEvent.change(search(), { target: { value: "绝密关键词" } });
  click("恢复上次筛选");
  expect(useDesk.getState().prefs.savedBoard).toEqual({ project: "b", filter: "unread" });
  second.unmount();
  board();
  expect(search().value).toBe("");
  expect(project().value).toBe("b");
  expect(screen.getByText("状态 · 未读")).toBeTruthy();
  click("清除筛选");
  expect(document.querySelectorAll(".wb-card")).toHaveLength(2);
  expect(useDesk.getState().prefs.savedBoard).toEqual({ project: "", filter: "all" });
  fireEvent.change(project(), { target: { value: "b" } });
  click("待审批");
  update(mock(["a"]));
  expect(project().value).toBe("");
  expect(document.querySelectorAll(".wb-card")).toHaveLength(1);
  click("恢复上次筛选");
  expect(useDesk.getState().prefs.savedBoard).toBeUndefined();
});
