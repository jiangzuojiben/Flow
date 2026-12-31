// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentSessionRecord, AppStateSnapshot, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { selected, show, useOverlay } from "./actions";
import { useActivity } from "./activity";
import { blankPrompt, useBuffers, useDesk } from "./desk";
import { useNoticeTarget } from "./notifications";
import { useShortcuts } from "./shortcuts";
import { Rail, Sidebar } from "./Sidebar";
import { emptyLayout, openTab, removeTab, splitTab, type DraftTab, type Tab } from "./tabs";

const now = "2026-12-31T00:00:00Z";
const main: WorktreeRecord = {
  id: "work", projectId: "p", name: "Flow (main)", branch: "main", path: "/flow", baseRef: "main", baseCommit: "abc",
  isMainCheckout: true, status: "ready", createdAt: now, updatedAt: now,
};
const other = { ...main, id: "other", name: "文档", branch: "docs", path: "/docs", isMainCheckout: false };
const draft: DraftTab = { id: "draft:1", kind: "draft", providerId: "mock", policy: "plan_readonly", title: "发布计划" };
const session = (id: string, patch: Partial<AgentSessionRecord> = {}): AgentSessionRecord => ({
  id, title: id, worktreeId: main.id, projectId: "p", surface: "chat", providerId: "mock", policy: "plan_readonly",
  status: "idle", createdAt: now, updatedAt: now, ...patch,
});
const tab = (id: string): Tab => ({ kind: "session", id });
const setPrompt = (id: string) => useBuffers.getState().setPrompt(id, { text: "未发送的私密内容", attachments: [] });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const list = () => screen.getByRole("list", { name: "main 的会话和草稿" });
const items = () => within(list()).getAllByRole("button");

function setup(data: Partial<AppStateSnapshot>) {
  const snapshot: AppStateSnapshot = {
    ...useFlowStore.getInitialState().snapshot,
    projects: [{ id: "p", name: "Flow", repoPath: main.path, defaultBranch: "main", isGitRepo: true, createdAt: now, updatedAt: now }],
    worktrees: [main, other], ...data,
  };
  useFlowStore.setState({ ready: true, selectedWorktreeId: other.id, selectedProjectId: "p", activeNav: "workspace",
    refreshDiff: vi.fn(), dispatchCommand: vi.fn(), snapshot, socketSnapshot: snapshot });
  render(createElement(Sidebar));
  return snapshot;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useActivity.setState(useActivity.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
  useNoticeTarget.setState(useNoticeTarget.getInitialState(), true);
  useOverlay.setState(useOverlay.getInitialState(), true);
});

it("keeps all nine same-provider sessions and the tenth, unsent draft reachable from the compact summary", () => {
  const titles = ["检查文案", "复核队列顺序", "检查重试次数", "准备发布", "修复样式", "设计交互", "复现重复提交", "比对空队列", "校对缓存"];
  const sessions = titles.map((title, i) => session("s" + i, { title }));
  const layout = openTab(emptyLayout(), draft);
  useDesk.setState({ layouts: { work: layout } });
  setPrompt(draft.id);
  setup({ agentSessions: [...sessions, session("foreign", { worktreeId: other.id, title: titles[1] })] });
  const toggle = button("展开 main 的会话 · 9 会话 · 1 草稿");
  expect(toggle.textContent).toBe("9 会话 · 1 草稿");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("list")).toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-controls")).toBe(list().id);
  expect(selected().wt?.id).toBe(other.id);
  expect(useDesk.getState().layouts.work).toBe(layout);
  expect(items()).toHaveLength(10);
  expect(items()[0].textContent).toContain("发布计划");
  expect(list().innerHTML).not.toContain("未发送的私密内容");
  for (const { id, title } of sessions) {
    fireEvent.click(within(list()).getByText(title));
    expect(selected().tab).toMatchObject({ kind: "session", id });
    expect(items()[1].getAttribute("aria-current")).toBe("page");
  }
  fireEvent.click(button(/打开草稿 发布计划/));
  expect(selected().tab).toMatchObject(draft);
  expect(useBuffers.getState().prompts[draft.id].text).toBe("未发送的私密内容");
  fireEvent.click(toggle);
  expect(screen.queryByRole("list")).toBeNull();
  fireEvent.click(button("查看 main 的全部会话"));
  expect(useOverlay.getState().overlay).toEqual({ type: "sessionCenter", worktreeId: main.id });
  expect(useFlowStore.getState().dispatchCommand).not.toHaveBeenCalled();
});

it("ranks real requests, then attached and closed drafts, then visits across panes ahead of background activity", () => {
  const approval = { id: "a", sessionId: "请求", title: "批准", options: [] };
  const question = { ...approval, id: "q", questions: [{ header: "", question: "继续？", options: [], multiple: false }] };
  const layout = {
    ...emptyLayout(), focused: 1,
    groups: [
      { tabs: [tab("其他分屏")], active: "其他分屏" },
      { tabs: ["出错", "后台更新", "上次打开", "请求", "当前", "附带草稿"].map(tab),
        active: "当前", recent: ["当前", "请求", "已移除", "附带草稿"], previous: "上次打开" },
    ],
    closed: [draft],
  };
  useDesk.setState({ layouts: { work: layout } });
  useActivity.setState({ unread: ["请求", "后台更新"] });
  [draft.id, "请求", "附带草稿"].forEach(setPrompt);
  const snapshot = setup({
    agentSessions: [session("出错", { status: "error" }), session("后台更新", { updatedAt: "2027-01-02" }),
      session("请求", { status: "running" }), session("当前"), session("上次打开"), session("其他分屏"), session("附带草稿")],
    agentApprovals: [approval, question],
    teamRooms: [{ id: "room", name: "群聊决策", projectId: "p", worktreeId: main.id, topic: "讨论", moderatorBotId: "bot",
      memberBotIds: [], maxRounds: 3, currentRound: 1, deliverableKind: "report", status: "running", createdAt: now, updatedAt: now }],
    decisionGates: [{ id: "gate", projectId: "p", sourceType: "teamwork", sourceId: "room",
      status: "needs_you", title: "选项", question: "继续？", options: [], createdAt: now }],
  });
  render(createElement(Rail));
  expect(button("活动 · 3 项待回应 · 2 条未读")).toBeTruthy();
  const toggle = button("展开 main 的会话 · 8 会话 · 3 草稿");
  fireEvent.click(toggle);
  expect(items().map(el => el.querySelector(".wt-session-name")?.textContent)).toEqual([
    "请求", "群聊决策", "附带草稿", "发布计划", "当前", "上次打开", "其他分屏", "出错", "后台更新",
  ]);
  expect(items()[0].getAttribute("aria-label")).toContain("2 项待回应 · 有草稿 · 未读");
  expect(items()[0].title).toContain("待审批 · 待回答");
  expect(items()[1].textContent).toContain("待决策");
  act(() => useDesk.getState().configure({ workspaceView: { ...useDesk.getState().prefs.workspaceView, groupBy: "status" } }));
  expect(button("待回应 · 1")).toBeTruthy();
  expect(items()).toHaveLength(9);
  const next = { ...snapshot, agentApprovals: [question] };
  act(() => useFlowStore.setState({ snapshot: next, socketSnapshot: next }));
  expect(items()[0].textContent).toContain("待回答");
  fireEvent.click(button(/打开群聊 群聊决策/));
  expect(selected().tab).toMatchObject({ kind: "room", id: "room" });
  expect(useDesk.getState().prefs.sidebarBody).toBe("workspaces");
  expect(useNoticeTarget.getState().target).toBeUndefined();
  fireEvent.click(button(/打开草稿 发布计划/));
  expect(selected().tab).toMatchObject(draft);
  expect(selected().layout?.closed).toHaveLength(0);
  expect(useFlowStore.getState().dispatchCommand).not.toHaveBeenCalled();
});

it("disambiguates repeated names only, and targets the real split or closed tab even with colliding ID suffixes", () => {
  const layout = splitTab(openTab(emptyLayout(), tab("model-a")), tab("model-b"), "right");
  const closed = removeTab(openTab(layout, tab("cli-123456")), "cli-123456");
  useDesk.setState({ layouts: { work: closed } });
  setup({ agentSessions: [
    session("model-a", { title: "同名", model: "small" }), session("model-b", { title: "同名", model: "large" }),
    session("cli-123456", { title: "复核", surface: "cli", providerSessionId: "private-native-id" }),
    session("chat-123456", { title: "复核" }), session("only", { title: "唯一", model: "unique-model" }),
  ] });
  fireEvent.click(button(/展开 main 的会话/));
  expect(list().innerHTML).not.toMatch(/private-native-id|unique-model/);
  fireEvent.click(button(/打开会话 同名 .*small/));
  expect(selected().layout?.focused).toBe(0);
  expect(selected().tab?.id).toBe("model-a");
  fireEvent.click(button(/打开会话 同名 .*large/));
  expect(selected().layout?.focused).toBe(1);
  expect(selected().tab?.id).toBe("model-b");
  fireEvent.click(button(/打开会话 复核 .*#cli-123456/));
  expect(selected().tab).toMatchObject({ id: "cli-123456", kind: "session" });
  expect(selected().layout?.closed).toHaveLength(0);
  expect(selected().layout?.groups.flatMap(g => g.tabs).filter(t => t.id === "cli-123456")).toHaveLength(1);
});

it("tracks real draft presence without counting blank placeholders, recovery-only copies or cleared prompts", () => {
  const recovery = { ...draft, id: "recovery", recoveryOnly: true };
  const layout = openTab(openTab(emptyLayout(), { ...draft, placeholder: true }), recovery);
  useDesk.setState({ layouts: { work: layout } });
  setPrompt(recovery.id);
  setup({});
  expect(screen.queryByRole("button", { name: /展开 main 的会话/ })).toBeNull();
  act(() => setPrompt(draft.id));
  fireEvent.click(button("展开 main 的会话 · 0 会话 · 1 草稿"));
  expect(items()).toHaveLength(1);
  act(() => useBuffers.getState().setPrompt(draft.id, blankPrompt));
  expect(screen.queryByRole("list")).toBeNull();
  expect(screen.queryByRole("button", { name: /main 的会话/ })).toBeNull();
});

it("scopes each disclosure, session center, terminal and quick chat to its own workspace", () => {
  setup({
    agentSessions: [session("a", { title: "复核" }), session("b", { title: "复核", worktreeId: other.id })],
    terminals: [{ id: "shell", worktreeId: main.id, title: "终端", shell: "pwsh", cwd: main.path, status: "running",
      cols: 80, rows: 24, createdAt: now }],
  });
  fireEvent.click(button(/展开 main 的会话/));
  fireEvent.click(button(/展开 文档 的会话/));
  expect(screen.getAllByRole("list")).toHaveLength(2);
  expect(items()).toHaveLength(1);
  fireEvent.click(button("查看 main 的全部会话"));
  expect(useOverlay.getState().overlay).toEqual({ type: "sessionCenter", worktreeId: main.id });
  expect(selected().wt?.id).toBe(other.id);
  act(() => show(null));
  fireEvent.click(screen.getByTitle("显示终端"));
  expect(selected().wt?.id).toBe(main.id);
  expect(selected().tab).toMatchObject({ kind: "terminal", id: "shell" });
  fireEvent.click(button(/收起 main 的会话/));
  const docs = screen.getByRole("list", { name: "文档 的会话和草稿" });
  fireEvent.click(within(docs).getByText("复核"));
  expect(selected().tab?.id).toBe("b");
  fireEvent.click(within(document.getElementById("wt-work")!).getByLabelText("在此工作区新建聊天"));
  expect(selected().wt?.id).toBe(main.id);
  expect(selected().tab?.kind).toBe("draft");
  expect(button("展开 main 的会话 · 1 会话 · 0 草稿")).toBeTruthy();
  fireEvent.click(screen.getByText(other.branch));
  expect(selected().wt?.id).toBe(other.id);
  expect(selected().tab?.id).toBe("b");
});

it("revalidates against the live snapshot and respects unsaved editors without falling back to a namesake", () => {
  const snapshot = setup({ agentSessions: [
    session("a", { title: "复核" }), session("b", { title: "复核", worktreeId: other.id }),
  ] });
  fireEvent.click(button(/展开 main 的会话/));
  const row = button(/打开会话 复核/);
  act(() => useFlowStore.setState({ socketSnapshot: undefined }));
  expect(row.hasAttribute("disabled")).toBe(true);
  act(() => useFlowStore.setState({ socketSnapshot: { ...snapshot, agentSessions: snapshot.agentSessions.slice(1) } }));
  fireEvent.click(row);
  expect(selected().wt?.id).toBe(other.id);
  expect(selected().tab).toBeUndefined();
  expect(useFlowStore.getState().sessionNotice).toContain("已移除");
  act(() => {
    useFlowStore.setState({ socketSnapshot: snapshot });
    useNoticeTarget.setState({ editors: [{ title: "编辑中", busy: false }] });
  });
  fireEvent.click(row);
  expect(useNoticeTarget.getState().confirmation?.target).toMatchObject({ kind: "session", id: "a", worktreeId: main.id });
  expect(selected().wt?.id).toBe(other.id);
  expect(useFlowStore.getState().dispatchCommand).not.toHaveBeenCalled();
});

it("keeps workspace shortcuts and reveal separate from list focus, project/Bot folding and editing", () => {
  vi.useFakeTimers();
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
  function Shortcuts() {
    useShortcuts();
    return null;
  }
  render(createElement(Shortcuts));
  setup({ agentSessions: [session("a"), session("b"), session("c"), session("d", { worktreeId: other.id })] });
  const key = (el: Element, key: string) => fireEvent.keyDown(el, { key, code: key });
  const frame = () => act(() => vi.advanceTimersByTime(40));
  const heads = [...document.querySelectorAll<HTMLButtonElement>(".wt-top")];
  const toggle = button(/展开 main 的会话/);
  fireEvent.click(button("Bots"));
  heads[0].focus();
  fireEvent.keyDown(heads[0], { key: "ArrowRight", isComposing: true });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  key(heads[0], "ArrowRight");
  frame();
  expect(document.activeElement).toBe(items()[0]);
  key(items()[0], "ArrowDown");
  expect(document.activeElement).toBe(items()[1]);
  key(items()[1], "End");
  expect(document.activeElement).toBe(items()[2]);
  key(items()[2], "Home");
  expect(document.activeElement).toBe(items()[0]);
  key(items()[0], "Escape");
  expect(document.activeElement).toBe(heads[0]);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  toggle.focus();
  key(toggle, "ArrowDown");
  frame();
  expect(document.activeElement).toBe(items()[0]);
  key(items()[0], "ArrowLeft");
  expect(document.activeElement).toBe(toggle);
  fireEvent.click(toggle);
  frame();
  expect(scroll).toHaveBeenLastCalledWith({ block: "nearest" });
  expect(scroll.mock.instances.at(-1)).toBe(items()[0]);
  expect(useDesk.getState().prefs.collapsed).toEqual(["bots"]);
  expect(selected().wt?.id).toBe(other.id);
  key(heads[0], "ArrowDown");
  expect(document.activeElement).toBe(heads[1]);
  fireEvent.keyDown(items()[0], { key: "1", code: "Digit1", ctrlKey: true });
  frame();
  expect(selected().wt?.id).toBe(main.id);
  expect(scroll.mock.instances.at(-1)).toBe(document.getElementById("wt-work"));
  fireEvent.keyDown(items()[0], { key: "2", code: "Digit2", ctrlKey: true });
  frame();
  expect(selected().wt?.id).toBe(other.id);
  fireEvent.click(button("Bots"));
  expect(items()).toHaveLength(3);
  fireEvent.click(screen.getByText("Flow"));
  expect(screen.queryByRole("list")).toBeNull();
  fireEvent.click(screen.getByText("Flow"));
  expect(items()).toHaveLength(3);
  fireEvent.doubleClick(button(/收起 main 的会话/));
  expect(useOverlay.getState().overlay).toBeNull();
  key(document.querySelector(".wt-top")!, "F2");
  expect(useOverlay.getState().overlay).toMatchObject({ type: "editWorktree", wt: { id: main.id } });
});
