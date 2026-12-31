// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppStateSnapshot } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { useOverlay } from "./actions";
import { markRead, openWorkspacesSidebar, useActivity, useConversationActivity } from "./activity";
import { ActivityInbox } from "./ActivityInbox";
import { useBuffers, useDesk } from "./desk";
import { Features } from "./Features";
import { openFromList, useDesktopNotifications, useNoticeTarget } from "./notifications";
import { clearRevealHighlight } from "./revealHighlight";
import { Search } from "./Search";
import SessionCenter from "./SessionCenter";
import { Rail, Sidebar } from "./Sidebar";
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
  clearRevealHighlight();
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
  click("近期动态");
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

it("keeps the exact request and checkout through history, clear, scope removal and marking results read", () => {
  const question = { ...approval, id: "second", questions: [{ header: "", question: "确认发布？", multiple: false, options: [] }] };
  update({ agentApprovals: [approval, question, { ...approval, id: "elsewhere", sessionId: "sb" }] });
  useActivity.setState({ unread: ["sa", "sb"] });
  const saved = { scope: "wt:wa", query: "", agent: "", surface: "", filter: "attention" as const, requestStatus: "待回答" as const };
  useOverlay.setState({ overlay: { type: "sessionCenter", saved } });
  function CenterOrHistory() {
    const overlay = useOverlay(s => s.overlay);
    if (overlay?.type === "search") return createElement(Search, { ...overlay, initialQuery: overlay.query });
    return overlay?.type === "sessionCenter" ? createElement(SessionCenter, { ...overlay, Editor: editor }) : null;
  }
  render(createElement(CenterOrHistory));
  const scope = () => screen.getByLabelText("按项目筛选会话") as HTMLSelectElement;
  const type = () => screen.getByLabelText("按请求类型筛选") as HTMLSelectElement;
  const rows = () => [...document.querySelectorAll<HTMLElement>(".session-item")];
  expect(rows().map(row => row.dataset.session)).toEqual(["sa"]);
  expect(within(rows()[0]).getByText("确认发布？")).toBeTruthy();
  expect(within(rows()[0]).getByRole("button", { name: /^待回答/ })).toBeTruthy();
  expect(screen.getByText("1 个会话 · 1 项请求")).toBeTruthy();
  click("在当前范围搜历史");
  expect(useOverlay.getState().overlay).toMatchObject({ type: "search", range: "wt:wa", center: { saved } });
  fireEvent.keyDown(screen.getByLabelText("搜索内容"), { key: "Escape" });
  expect(type().value).toBe("待回答");
  expect(scope().value).toBe("wt:wa");
  click("结果标为已读");
  expect(useActivity.getState().unread).toEqual(["sb"]);
  menu("清除请求类型筛选");
  expect(type().value).toBe("");
  expect(scope().value).toBe("wt:wa");
  expect(screen.getByText("1 个会话 · 2 项请求")).toBeTruthy();
  fireEvent.change(type(), { target: { value: "待回答" } });
  fireEvent.change(scope(), { target: { value: "wt:wb" } });
  expect(rows()).toEqual([]);
  expect(screen.queryByText("结果标为已读")).toBeNull();
  update({ worktrees: mock(["a"]).worktrees });
  expect((screen.getByText("在当前范围搜历史") as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByText("结果标为已读")).toBeNull();
  click("查看全部项目");
  expect(type().value).toBe("待回答");
  expect(scope().value).toBe("");
  expect(useNoticeTarget.getState().target).toBeUndefined();
  fireEvent.click(within(rows()[0]).getByRole("button", { name: /^待回答/ }));
  expect(useNoticeTarget.getState().target).toMatchObject({ id: "second", kind: "question", sessionId: "sa" });
  expect(useFlowStore.getState().dispatchCommand).not.toHaveBeenCalled();
});

it.each(["unread", "hasDraft"] as const)("keeps saved %s scoped and ignores a stray request subtype", filter => {
  useBuffers.getState().setPrompt("sa", { text: "草稿", attachments: [] });
  useBuffers.getState().setPrompt("sb", { text: "其他项目", attachments: [] });
  useActivity.setState({ unread: ["sa", "sb"] });
  render(createElement(SessionCenter, { Editor: editor, saved: {
    scope: "a", query: "", agent: "", surface: "", filter, requestStatus: "待决策",
  } }));
  expect(screen.queryByLabelText("按请求类型筛选")).toBeNull();
  expect(document.querySelectorAll(".session-item")).toHaveLength(1);
  expect(document.querySelector('[data-session="sa"]')).toBeTruthy();
  click("待回应");
  expect((screen.getByLabelText("按请求类型筛选") as HTMLSelectElement).value).toBe("");
  expect(screen.getByText("0 个会话 · 0 项请求")).toBeTruthy();
});

it("keeps completed activity chronological and current exceptions separate from requests", () => {
  const snap = mock(["a", "b", "c", "d"]);
  const [a, b, c, d] = snap.agentSessions;
  update({ ...snap, agentSessions: [a, b, { ...c, status: "error" }, { ...d, surface: "cli" }],
    recentEvents: [event(60_000, "session.turn.completed", "sb")], agentApprovals: [approval] });
  render(createElement(SessionCenter, { Editor: editor }));
  const ids = () => [...document.querySelectorAll<HTMLElement>(".session-item")].map(r => r.dataset.session);
  click("待回应");
  expect(ids()).toEqual(["sa"]);
  click("异常");
  expect(ids().sort()).toEqual(["sc", "sd"]);
  click("近期动态");
  expect(ids()[0]).toBe("sb");
  expect(screen.getByText("已完成")).toBeTruthy();
  expect(screen.getByText("失败")).toBeTruthy();
  update({ agentApprovals: [] });
  expect(screen.getByText("已处理或撤回")).toBeTruthy();
  click("待回应");
  expect(ids()).toEqual([]);
  expect(useFlowStore.getState().dispatchCommand).not.toHaveBeenCalled();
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
  click("待回应 · 1 项请求");
  expect(useFlowStore.getState().activeNav).toBe("workspace");
  expect(useDesk.getState().prefs.sidebarBody).toBe("activity");
  expect(screen.getByLabelText("活动收件箱")).toBeTruthy();
  act(() => openWorkspacesSidebar());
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
  click("近期动态");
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
  click("近期动态");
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

it("exposes request subtypes and exceptions as distinct workspace choices without navigating", () => {
  const [a, b] = mock(["a", "b"]).agentSessions;
  const question = { ...approval, id: "ask", questions: [{ header: "", question: "再核对？", multiple: false, options: [] }] };
  update({ agentSessions: [a, { ...b, status: "error" }], agentApprovals: [approval, question] });
  render(createElement(Sidebar));
  menu("筛选工作区");
  const visible = (name: string) => {
    const option = screen.getByRole("menuitemradio", { name });
    fireEvent.click(option);
    expect(option.getAttribute("aria-checked")).toBe("true");
    return [...document.querySelectorAll<HTMLElement>(".wt-top")].map(row => row.dataset.worktree);
  };
  expect(visible("仅看待回应")).toEqual(["wa"]);
  expect(visible("仅看待决策")).toEqual([]);
  expect(visible("仅看待审批")).toEqual(["wa"]);
  expect(visible("仅看待回答")).toEqual(["wa"]);
  expect(visible("仅看异常")).toEqual(["wb"]);
  expect(useFlowStore.getState().selectedWorktreeId).toBe("wb");
  expect(useFlowStore.getState().dispatchCommand).not.toHaveBeenCalled();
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
  click("待回应");
  update(mock(["a"]));
  expect(project().value).toBe("");
  expect(document.querySelectorAll(".wb-card")).toHaveLength(1);
  click("恢复上次筛选");
  expect(useDesk.getState().prefs.savedBoard).toBeUndefined();
});

it("toggles Orca-style sidebar Activity Inbox from the rail and supports filters, search, and bulk actions", () => {
  update({
    agentApprovals: [approval],
    recentEvents: [event(1, "session.turn.completed", "sb")],
  });
  act(() => useActivity.setState({ unread: ["sb"] }));
  render(createElement("div", null, createElement(Rail), createElement(Sidebar)));

  const activityBtn = () => screen.getByRole("button", { name: /^活动/ });
  fireEvent.click(activityBtn());
  expect(useFlowStore.getState().activeNav).toBe("workspace");
  expect(useDesk.getState().prefs.sidebarBody).toBe("activity");
  expect(useDesk.getState().prefs.leftOpen).toBe(true);
  expect(screen.getByLabelText("活动收件箱")).toBeTruthy();
  expect(screen.getByText("审核")).toBeTruthy();

  // Re-clicking active Activity rail button collapses the sidebar
  fireEvent.click(activityBtn());
  expect(useDesk.getState().prefs.leftOpen).toBe(false);
  fireEvent.click(activityBtn());
  expect(useDesk.getState().prefs.leftOpen).toBe(true);

  // A read row stays in place without contributing to the unread + to-do count.
  fireEvent.click(screen.getByRole("button", { name: "未读与待办" }));
  expect(useDesk.getState().prefs.activityUnreadOnly).toBe(true);
  expect(screen.getByLabelText("共 2 条活动")).toBeTruthy();
  expect(screen.getByText("待回应 · 1 项请求")).toBeTruthy();
  const unreadRow = document.querySelector('[data-activity-key="session:sb"]')!;
  expect(unreadRow).toBeTruthy();
  fireEvent.click(within(unreadRow as HTMLElement).getByRole("button", { name: /同名会话/ }));
  expect(useActivity.getState().unread).not.toContain("sb");
  expect(document.querySelector('[data-activity-key="session:sb"]')).toBeTruthy();
  expect(screen.getByText("已读暂留")).toBeTruthy();
  expect(screen.getByLabelText("共 1 条活动")).toBeTruthy();
  expect(screen.getByText("待回应 · 1 项请求")).toBeTruthy();

  // Search filters list and bulk clear dismisses read news
  fireEvent.click(screen.getByRole("button", { name: "未读与待办" }));
  fireEvent.click(screen.getByLabelText("选择活动条目"));
  expect(screen.getByText(/已选 \d+ 项/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "清除" }));
  expect(document.querySelector('[data-activity-key="session:sb"]')).toBeNull();
  // Pending approval to-do stays visible after bulk clear
  expect(document.querySelector('[data-activity-key="session:sa"]')?.textContent).toContain("待审批");
});

it("shows one identifiable task per chat, even for three identical questions in the same checkout", () => {
  const tasks = ["登录", "支付", "注销"];
  const chats = tasks.map((name, index) => ({ ...mock(["a"]).agentSessions[0], id: "session-" + index,
    title: "Flow Mock Chat", lastMessage: "检查" + name + "\n下一行不展示", status: "running" as const }));
  const requests = chats.map((s, i) => ({ ...approval, sessionId: s.id, id: "request-" + i,
    questions: [{ header: "", question: "需要检查哪些部分？", multiple: false, options: [] }] }));
  update({ agentSessions: chats, agentApprovals: requests });
  useBuffers.getState().setPrompt(chats[0].id, { text: "绝密草稿", attachments: [] });
  render(createElement(ActivityInbox));
  const list = () => screen.getAllByRole("listitem");
  expect(list()).toHaveLength(3);
  expect(screen.getByText("待回应 · 3 项请求")).toBeTruthy();
  expect(new Set(list().map(r => r.textContent)).size).toBe(3);
  for (const row of list()) {
    expect(row.textContent).toContain("需要检查哪些部分？");
    expect(row.textContent).not.toMatch(/运行中|下一行不展示|绝密草稿/);
    expect(within(row).queryByRole("checkbox")).toBeNull();
  }
  tasks.forEach(t => expect(screen.getByText(new RegExp("^检查" + t))).toBeTruthy());
  expect(chats.every(chat => chat.title === "Flow Mock Chat")).toBe(true);
  act(() => useDesk.getState().configure({ agentTitles: true, activityStatusFilter: "attention" }));
  tasks.forEach(t => expect(screen.getByText(new RegExp("检查" + t))).toBeTruthy());
  expect(screen.queryByText(/下一行不展示|绝密草稿/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /检查支付/ }));
  expect(useNoticeTarget.getState().target).toEqual({ kind: "question", id: "request-1", sessionId: "session-1", worktreeId: "wa" });
  expect(useFlowStore.getState().dispatchCommand).not.toHaveBeenCalled();
  update({ agentApprovals: [requests[0], requests[2]] });
  expect(list()).toHaveLength(2);
  expect(screen.getByText("待回应 · 2 项请求")).toBeTruthy();
  expect(screen.queryByText(/检查支付/)).toBeNull();
  act(() => useDesk.getState().configure({ activityStatusFilter: "all" }));
  expect(list()).toHaveLength(3);
  expect(screen.getAllByText("运行中")).toHaveLength(1);
});

it("can filter and navigate every request in a merged row without resolving it or losing other requests", () => {
  const q = { ...approval, id: "second", questions: [{ header: "", question: "再查支付吗？", multiple: false, options: [] }] };
  const gate = { id: "gate", sourceType: "session" as const, sourceId: "sa", projectId: "a", status: "needs_you" as const,
    title: "发布范围", question: "发布吗？", options: [{ id: "yes", label: "允许发布" }], createdAt: new Date().toISOString() };
  update({ agentApprovals: [approval, q], decisionGates: [gate] });
  act(() => useActivity.setState({ unread: ["sa"] }));
  const inbox = render(createElement(ActivityInbox));
  fireEvent.click(screen.getByLabelText("搜索活动"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "再查支付" } });
  const row = within(screen.getByRole("listitem"));
  expect(row.getByLabelText("未读")).toBeTruthy();
  fireEvent.click(row.getByRole("button", { name: /发布范围/ }));
  expect(row.getByRole("button", { name: "允许发布" })).toBeTruthy();
  act(() => useFlowStore.setState({ socketSnapshot: undefined }));
  expect((row.getByRole("button", { name: "允许发布" }) as HTMLButtonElement).disabled).toBe(true);
  expect((row.getByRole("button", { name: /再查支付/ }) as HTMLButtonElement).disabled).toBe(true);
  update({});
  fireEvent.click(row.getByRole("button", { name: /再查支付/ }));
  expect(useNoticeTarget.getState().target?.id).toBe("second");
  fireEvent.click(row.getByRole("button", { name: /待审批/ }));
  expect(useNoticeTarget.getState().target?.id).toBe("request");
  inbox.unmount();
  render(createElement(SessionCenter, { Editor: editor }));
  fireEvent.change(screen.getByLabelText("搜索会话"), { target: { value: "再查支付" } });
  fireEvent.click(screen.getByRole("button", { name: /3 项请求/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: /再查支付/ }));
  expect(useNoticeTarget.getState().target?.id).toBe("second");
  expect(useFlowStore.getState().dispatchCommand).not.toHaveBeenCalled();
  update({ agentApprovals: [approval] });
  expect(screen.queryByText("再查支付吗？")).toBeNull();
});

it("counts requests once, preserves an inline decision note and never answers on filter changes", () => {
  const gate = { id: "scope-gate", sourceType: "session" as const, sourceId: "sa", projectId: "a", status: "needs_you" as const,
    title: "复核范围", question: "发布吗？", options: [{ id: "yes", label: "允许发布" }], createdAt: new Date().toISOString() };
  const [a, b] = mock(["a", "b"]).agentSessions;
  update({ agentSessions: [a, { ...b, surface: "cli" }], agentApprovals: [approval], decisionGates: [gate] });
  useActivity.setState({ unread: ["sa"] });
  render(createElement(ActivityInbox));
  const selectStatus = (name: string) => {
    menu("按状态筛选");
    fireEvent.click(screen.getByRole("menuitem", { name }));
  };
  click("未读与待办");
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByText("待回应 · 2 项请求")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /复核范围/ }));
  const note = () => screen.getByLabelText("决定说明（可选）") as HTMLTextAreaElement;
  fireEvent.change(note(), { target: { value: "先保留说明" } });
  selectStatus("待审批");
  expect(screen.queryByRole("region")).toBeNull();
  expect(screen.getByText("待回应 · 1 项请求")).toBeTruthy();
  selectStatus("待回答");
  expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  selectStatus("待决策");
  expect(note().value).toBe("先保留说明");
  expect(screen.getByText("待回应 · 1 项请求")).toBeTruthy();
  selectStatus("待回应");
  menu("全部标为已读");
  expect(screen.getByLabelText("共 1 条活动")).toBeTruthy();
  expect(screen.getByText("待回应 · 2 项请求")).toBeTruthy();
  click("未读与待办");
  selectStatus("异常");
  expect(screen.getByRole("listitem").textContent).toContain("CLI 离线");
  expect(screen.queryByText(/项请求/)).toBeNull();
  expect(useFlowStore.getState().dispatchCommand).not.toHaveBeenCalled();
});

it("keeps full-page TeamWork inbox conversations unique and preserves the processed gate view", () => {
  const session = { ...mock(["a"]).agentSessions[0], status: "running" as const, title: "Flow Mock Chat" };
  const question = { ...approval, id: "another", questions: [{ header: "", question: "检查支付？", multiple: false, options: [] }] };
  const gate = { id: "past", projectId: "a", sourceType: "session" as const, sourceId: session.id,
    status: "canceled" as const, title: "已结束的闸门", question: "发布吗？", options: [], createdAt: session.updatedAt };
  update({ agentSessions: [session], agentApprovals: [approval, question], decisionGates: [gate] });
  useFlowStore.setState({ activeNav: "inbox" });
  useActivity.setState({ unread: [session.id] });
  render(createElement(Features, {}));
  expect(document.querySelectorAll(".inbox .activity-row")).toHaveLength(1);
  click("全部");
  expect(screen.getByText("已撤回")).toBeTruthy();
  expect(document.querySelectorAll(".inbox .activity-row")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: /#sa .*2 项待回应/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: /检查支付/ }));
  expect(useNoticeTarget.getState().target?.id).toBe("another");
  expect(useFlowStore.getState().dispatchCommand).not.toHaveBeenCalled();
});

it("lists every question from the same running session on the board in arrival order", () => {
  const running = { ...mock(["a"]).agentSessions[0], status: "running" as const };
  const question = { ...approval, id: "second", questions: [{ header: "", question: "是否检查注销？", multiple: false, options: [] }] };
  update({ agentSessions: [running], agentApprovals: [approval, question] });
  render(createElement(WorkspaceBoard, { Editor: editor }));
  expect(screen.queryByLabelText("会话运行中")).toBeNull();
  click("待回应");
  expect(screen.getByRole("status").textContent).toBe("1 个工作区 · 2 项请求");
  const filters = within(screen.getByRole("group", { name: "看板筛选" }));
  fireEvent.click(filters.getByRole("button", { name: "待回答" }));
  expect(screen.getByRole("status").textContent).toBe("1 个工作区 · 1 项请求");
  expect(document.querySelector(".wb-decision")?.textContent).toBe("待回答");
  act(() => useFlowStore.setState({ socketSnapshot: undefined }));
  expect(document.querySelector(".wb-decision:disabled")).toBeTruthy();
  update({});
  fireEvent.click(filters.getByRole("button", { name: "待决策" }));
  expect(document.querySelector(".wb-card")).toBeNull();
  fireEvent.click(filters.getByRole("button", { name: "待回应" }));
  fireEvent.click(screen.getByRole("button", { name: /2 项请求/ }));
  expect(screen.getAllByRole("menuitem").map(item => item.textContent)).toEqual(["1 · 待审批 #sa · 审核", "2 · 待回答 #sa · 是否检查注销？"]);
  fireEvent.click(screen.getByRole("menuitem", { name: /注销/ }));
  expect(useNoticeTarget.getState().target?.id).toBe("second");
  expect(useFlowStore.getState().dispatchCommand).not.toHaveBeenCalled();
});

it("keeps the source room accessible and unread independent of a merged gate, including filtered navigation", () => {
  const now = new Date().toISOString();
  const room = { id: "room", projectId: "a", worktreeId: "wa", name: "登录讨论", topic: "核对登录",
    moderatorBotId: "bot", memberBotIds: [], maxRounds: 2, currentRound: 1, deliverableKind: "report" as const,
    status: "running" as const, createdAt: now, updatedAt: now };
  const gate = { id: "room-gate", sourceType: "teamwork" as const, sourceId: room.id, projectId: "a",
    status: "needs_you" as const, title: "登录结论", question: "继续吗？", options: [{ id: "yes", label: "继续" }], createdAt: now };
  update({ teamRooms: [room], decisionGates: [gate] });
  useActivity.setState({ unread: [room.id] });
  useDesk.getState().configure({ activityStatusFilter: "failed", activityUnreadOnly: true });
  render(createElement(ActivityInbox));
  act(() => openFromList({ kind: "gate", id: gate.id, worktreeId: "wa" }));
  const row = within(screen.getByRole("listitem"));
  expect(row.getByRole("region", { name: "登录结论" })).toBe(document.activeElement);
  expect(row.getByText("登录结论").closest(".decision")).toBe(document.activeElement);
  expect(row.queryByText("讨论中")).toBeNull();
  expect(row.queryByLabelText("从活动列表清除")).toBeNull();
  fireEvent.click(row.getByLabelText("标为已读"));
  expect(row.queryByLabelText("未读")).toBeNull();
  expect(row.getByText("待决策")).toBeTruthy();
  fireEvent.click(row.getByRole("button", { name: "打开群聊" }));
  expect(useDesk.getState().layouts.wa.groups[0].active).toBe(room.id);
  expect(useFlowStore.getState().dispatchCommand).not.toHaveBeenCalled();
  update({ decisionGates: [{ ...gate, status: "canceled" }] });
  expect(screen.queryByText("待决策")).toBeNull();
  act(() => useDesk.getState().configure({ activityStatusFilter: "all", activityUnreadOnly: false }));
  expect(screen.getByText("讨论中")).toBeTruthy();
});

it("highlights the active worktree card with a timed pulse on Reveal Current and disables when none selected", () => {
  vi.useFakeTimers();
  render(createElement("div", null, createElement(Rail), createElement(Sidebar)));
  // Start in Activity sidebar, then click Reveal Current -> returns to Workspaces and flashes card
  fireEvent.click(screen.getByRole("button", { name: /^活动/ }));
  expect(useDesk.getState().prefs.sidebarBody).toBe("activity");

  const revealBtn = screen.getByLabelText("显示当前项");
  expect(revealBtn.getAttribute("aria-disabled")).toBeNull();
  fireEvent.click(revealBtn);
  act(() => vi.advanceTimersByTime(50));
  expect(useDesk.getState().prefs.sidebarBody).toBe("workspaces");
  const card = document.getElementById("wt-wb");
  expect(card?.dataset.revealHighlight).toBe("true");
  expect(card?.classList.contains("reveal-highlight")).toBe(true);

  act(() => vi.advanceTimersByTime(1550));
  expect(document.getElementById("wt-wb")?.dataset.revealHighlight).toBeUndefined();

  // When no worktree is selected, Reveal Current is marked unavailable with a reason
  act(() => useFlowStore.setState({ selectedWorktreeId: null }));
  const disabledBtn = screen.getByLabelText(/显示当前项 · 当前没有打开的工作区/);
  expect(disabledBtn.getAttribute("aria-disabled")).toBe("true");
  expect(disabledBtn.classList.contains("is-unavailable")).toBe(true);
});
