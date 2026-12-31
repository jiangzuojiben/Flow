// @vitest-environment happy-dom
import { createElement, StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppStateSnapshot } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, selected, show, useOverlay } from "./actions";
import { useBuffers, useDesk } from "./desk";
import { useDraftStatus } from "./promptDrafts";
import { Search } from "./Search";
import { SearchVisits } from "./searchRecents";
import { emptyLayout, removeTab, type Tab } from "./tabs";

const session = (id: string): Tab => ({ id, kind: "session" });
const draft: Tab = { id: "draft:1", kind: "draft", providerId: "mock", title: "发布草案", policy: "plan_readonly" };
const file: Tab = { id: "file:src/queue.ts", kind: "file", path: "src/queue.ts", line: 12 };
const terminal: Tab = { id: "term", kind: "terminal" };
const room: Tab = { id: "room", kind: "room" };
const dispatch = vi.fn();
const input = () => screen.getByRole("combobox");
const key = (key: string) => fireEvent.keyDown(input(), { key });
const group = () => screen.getByRole("group", { name: "最近访问" });
const recent = () => within(group()).getAllByRole("option");
const titles = () => recent().map(row => row.querySelector("span")?.textContent);
const palette = () => act(() => show({ type: "search" }));
const range = (name: string) => {
  key("F6");
  fireEvent.click(screen.getByRole("menuitem", { name }));
};
function update(changes: Partial<AppStateSnapshot>) {
  const snapshot = { ...flow().snapshot, ...changes };
  act(() => useFlowStore.setState({ snapshot, socketSnapshot: snapshot }));
}
function visit(worktreeId: string, tab: Tab) {
  act(() => {
    flow().selectWorktree(worktreeId);
    desk().open(worktreeId, tab);
  });
}
function Dialog() {
  const overlay = useOverlay(s => s.overlay);
  return overlay?.type === "search" ? createElement(Search, { ...overlay, initialQuery: overlay.query }) : null;
}
function mount() {
  render(createElement(StrictMode, null, createElement(SearchVisits, { children: createElement(Dialog) })));
}

beforeEach(() => {
  dispatch.mockReset().mockResolvedValue({ paths: ["src/queue.ts"], truncated: false });
  const snapshot = {
    ...useFlowStore.getInitialState().snapshot,
    projects: ["Flow", "Docs"].map(id => ({ id, name: id, repoPath: "/" + id, isGitRepo: true })),
    worktrees: ["a", "b", "c"].map(id => ({ id, projectId: id === "b" ? "Docs" : "Flow",
      name: id === "c" ? "dev" : "main", path: "/" + id, branch: "main", baseCommit: "HEAD" })),
    agentSessions: [["a", "a", "当前"], ["a2", "a", "复核"], ["b", "b", "发布说明"], ["c", "c", "复核"]]
      .map(([id, worktreeId, title]) => ({ id, worktreeId, title, projectId: worktreeId === "b" ? "Docs" : "Flow",
        surface: "chat", providerId: "mock", updatedAt: "2026-12-20" })),
    terminals: [{ id: terminal.id, title: "构建", worktreeId: "a", status: "running" }],
    teamRooms: [{ id: room.id, name: "讨论", topic: "发布", worktreeId: "a", projectId: "Flow" }],
  } as AppStateSnapshot;
  useFlowStore.setState({ snapshot, socketSnapshot: snapshot, selectedWorktreeId: "a", ready: true,
    dispatchCommand: dispatch, refreshDiff: vi.fn() });
  useDesk.setState({ layouts: { a: { ...emptyLayout(), groups: [{ active: "a", tabs: [session("a"), draft] }] } } });
  useBuffers.setState({ prompts: { [draft.id]: { text: "不预览输入", attachments: [] } } });
});
afterEach(() => {
  cleanup();
  useOverlay.setState({ overlay: null });
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
  useDraftStatus.setState({ isolated: new Set() });
});

it("orders distinct focused tabs across checkouts ahead of commands, unaffected by background messages", () => {
  mount();
  visit("a", session("a2"));
  visit("a", room);
  visit("b", file);
  visit("a", terminal);
  visit("a", draft);
  visit("b", session("b"));
  visit("a", session("a"));
  palette();
  expect(titles()).toEqual(["发布说明", "发布草案", "构建", "queue.ts", "讨论"]);
  expect(input().getAttribute("aria-activedescendant")).toBe(recent()[0].id);
  expect(screen.getAllByText("发布说明")).toHaveLength(1);
  expect(screen.getAllByText("讨论")).toHaveLength(1);
  expect(screen.queryByText("当前")).toBeNull();
  expect(screen.queryByText(/不预览输入/)).toBeNull();
  expect(screen.getByText("会话中心")).toBeTruthy();
  expect(dispatch).not.toHaveBeenCalled();
  key("ArrowDown");
  update({ agentSessions: flow().snapshot.agentSessions.slice().reverse().map(s =>
    s.id === "a2" ? { ...s, lastMessage: "新消息", updatedAt: "2026-12-31" } : s) });
  expect(titles()).toEqual(["发布说明", "发布草案", "构建", "queue.ts", "讨论"]);
  expect(input().getAttribute("aria-activedescendant")).toBe(recent()[1].id);
  key("Enter");
  expect(selected().tab).toEqual(draft);
  expect(useOverlay.getState().overlay).toBeNull();
  palette();
  expect(titles()).toEqual(["当前", "发布说明", "构建", "queue.ts", "讨论"]);
  key("Enter");
  expect(selected().tab?.id).toBe("a");
});

it("honours both ranges, excludes intermediate and unvisited tabs, and leaves category and file searches alone", async () => {
  mount();
  visit("b", file);
  visit("c", session("c"));
  visit("a", session("a2"));
  palette();
  expect(titles()).toEqual(["复核", "queue.ts", "当前"]);
  range("Docs");
  expect(titles()).toEqual(["queue.ts"]);
  range("Flow");
  expect(titles()).toEqual(["复核", "当前"]);
  range("Flow / main");
  expect(titles()).toEqual(["当前"]);
  key("Tab");
  expect(screen.queryByText("最近访问")).toBeNull();
  expect(screen.getAllByRole("option")).toHaveLength(1);
  key("Escape");
  act(() => show({ type: "search", scope: "files" }));
  expect(screen.queryByText("最近访问")).toBeNull();
  await screen.findByTitle("src/queue.ts");
  expect(dispatch.mock.calls[0][0]).toMatchObject({ type: "files.list", worktreeId: "a" });
  key("Escape");
  palette();
  fireEvent.change(input(), { target: { value: "会话中心" } });
  expect(screen.queryByText("最近访问")).toBeNull();
  key("Enter");
  expect(useOverlay.getState().overlay).toMatchObject({ type: "sessionCenter", saved: { filter: "all", scope: "" } });
});

it("seeds only known pane visits and drops inaccessible, isolated, exited and closed targets", () => {
  const tabs = [session("a"), draft, session("a2"), room, terminal, file];
  useDesk.setState({ layouts: { a: { ...emptyLayout(), groups: [{ active: "a", tabs,
    recent: ["a", "gone", draft.id, draft.id, "a2", "room", "term"] }] } } });
  mount();
  palette();
  expect(titles()).toEqual(["发布草案", "复核", "讨论", "构建"]);
  update({ agentSessions: flow().snapshot.agentSessions.map(s => s.id === "a2" ? { ...s, botId: "private" } : s),
    roleBots: [{ id: "private", name: "专属", projectIds: ["Docs"] }] as AppStateSnapshot["roleBots"],
    terminals: flow().snapshot.terminals.map(t => ({ ...t, status: "exited" })) });
  expect(titles()).toEqual(["发布草案", "讨论"]);
  expect(screen.queryByText("构建")).toBeNull();
  act(() => useDraftStatus.setState({ isolated: new Set([draft.id]) }));
  expect(titles()).toEqual(["讨论"]);
  act(() => desk().update("a", l => removeTab(l, room.id)));
  expect(screen.queryByText("最近访问")).toBeNull();
  expect(screen.queryByText("讨论")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "会话" }));
  expect(screen.getByText("讨论")).toBeTruthy();
  expect(screen.getByText("当前")).toBeTruthy();
});

it("rejects stale owners, restricted and empty drafts, linked terminals and relative path escapes", () => {
  const restricted = { ...draft, botId: "private" };
  const blank = { ...draft, id: "draft:blank", title: "空白", placeholder: true };
  const unsafe = { ...file, path: "../queue.ts" };
  const tabs = [session("a"), restricted, blank, session("a2"), terminal, unsafe];
  update({ agentSessions: flow().snapshot.agentSessions.map(s => s.id === "a2" ? { ...s, projectId: "Docs" } : s),
    roleBots: [{ id: "private", projectIds: ["Docs"] }] as AppStateSnapshot["roleBots"],
    terminals: flow().snapshot.terminals.map(t => ({ ...t, linkedAgentSessionId: "a" })) });
  useDesk.setState({ layouts: { a: { ...emptyLayout(), groups: [{ active: "a", tabs, recent: tabs.map(t => t.id) }] } } });
  mount();
  palette();
  range("Flow / main");
  expect(screen.queryByText("最近访问")).toBeNull();
  expect(screen.queryByText("复核")).toBeNull();
  expect(screen.queryByText("构建")).toBeNull();
  expect(dispatch).not.toHaveBeenCalled();
});

it("tracks pane focus, updates names in place, and returns to the original pane", () => {
  useDesk.setState({ layouts: { a: { ...emptyLayout(), groups: [
    { active: "a", tabs: [session("a")] }, { active: "a2", tabs: [session("a2")] },
  ] } } });
  mount();
  act(() => desk().update("a", l => ({ ...l, focused: 1 })));
  palette();
  expect(titles()).toEqual(["当前"]);
  update({ agentSessions: flow().snapshot.agentSessions.map(s => s.id === "a" ? { ...s, title: "更新标题" } : s) });
  expect(titles()).toEqual(["更新标题"]);
  key("Enter");
  expect(selected().layout?.focused).toBe(0);
  expect(selected().layout?.groups).toHaveLength(2);
});

it("keeps a keyboard-selected command when an unvisited session arrives above it", () => {
  mount();
  visit("a", draft);
  palette();
  const options = screen.getAllByRole("option");
  const index = options.findIndex(button => button.textContent?.includes("会话中心"));
  expect(index).toBeGreaterThan(0);
  for (let i = 0; i < index; i++) key("ArrowDown");
  const chats = flow().snapshot.agentSessions;
  update({ agentSessions: [{ ...chats[0], id: "background", title: "后台任务" }, ...chats] });
  expect(titles()).toEqual(["当前"]);
  key("Enter");
  expect(useOverlay.getState().overlay?.type).toBe("sessionCenter");
});

it("does not hand Enter to a namesake or reopen a closed session when the selected tab disappears", () => {
  mount();
  visit("c", session("c"));
  visit("a", session("a2"));
  visit("a", session("a"));
  palette();
  expect(titles()).toEqual(["复核", "复核"]);
  act(() => desk().update("a", l => removeTab(l, "a2")));
  expect(titles()).toEqual(["复核"]);
  expect(input().hasAttribute("aria-activedescendant")).toBe(false);
  key("Enter");
  expect(selected().tab?.id).toBe("a");
  expect(desk().layouts.a.closed[0].id).toBe("a2");
  key("ArrowDown");
  key("Enter");
  expect(selected().wt?.id).toBe("c");
  expect(selected().tab?.id).toBe("c");
});

it("preflights the exact recent file before switching worktrees and retries without losing its tab state", async () => {
  mount();
  visit("a", file);
  visit("b", file);
  visit("a", session("a"));
  palette();
  expect(titles()).toEqual(["queue.ts", "queue.ts"]);
  expect(recent()[0].textContent).toContain("Docs");
  dispatch.mockRejectedValueOnce(new Error("EACCES")).mockResolvedValueOnce({ readable: true });
  await act(async () => { key("Enter"); });
  expect(dispatch.mock.calls[0][0]).toEqual({ type: "files.checkOpen", worktreeId: "b", path: file.path });
  expect(screen.getByText(/没有权限读取/)).toBeTruthy();
  expect(selected().wt?.id).toBe("a");
  await act(async () => { fireEvent.click(screen.getByText("重试")); });
  expect(selected().wt?.id).toBe("b");
  expect(selected().tab).toEqual(file);
});

it.each(["close", "range", "checkout", "disconnect", "path", "escape"])("ignores a late file check after %s", async reason => {
  let resolve!: () => void;
  dispatch.mockReturnValueOnce(new Promise<void>(done => { resolve = done; }));
  mount();
  visit("b", file);
  visit("a", session("a"));
  palette();
  key("Enter");
  if (reason === "close") act(() => desk().update("b", l => removeTab(l, file.id)));
  if (reason === "range") range("Flow");
  if (reason === "checkout") update({ worktrees: flow().snapshot.worktrees.map(w => w.id === "b" ? { ...w, branch: "new" } : w) });
  if (reason === "disconnect") act(() => useFlowStore.setState({ socketSnapshot: undefined }));
  if (reason === "path") act(() => desk().open("b", { ...file, path: "other/queue.ts" }));
  if (reason === "escape") key("Escape");
  await act(async () => resolve());
  expect(dispatch.mock.calls[0][1].aborted).toBe(true);
  expect(selected().wt?.id).toBe("a");
  expect(selected().tab?.id).toBe("a");
  expect(screen.queryByText("最近访问")).toBeNull();
  expect(screen.queryByText("正在打开文件…")).toBeNull();
});
