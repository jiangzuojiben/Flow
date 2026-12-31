// @vitest-environment happy-dom
import { createElement, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AGENT_CATALOG, type AppStateSnapshot, type MessageMatch } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { useMessageTarget, useOverlay } from "./actions";
import { useActivity } from "./activity";
import { Timeline, type DisplayMessage } from "./Chat";
import { useDesk } from "./desk";
import { invalidateFiles } from "./fileCache";
import { symbolQuery } from "./fileSearch";
import { Search } from "./Search";
import SessionCenter from "./SessionCenter";
import { pages } from "./settings/pages";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}
const dispatch = vi.fn();
const field = () => screen.getByLabelText("搜索内容");
const options = () => screen.getAllByRole("option");
const query = (value: string) => fireEvent.change(field(), { target: { value } });
const range = (name: string) => {
  fireEvent.keyDown(field(), { key: "F6" });
  fireEvent.click(screen.getByRole("menuitem", { name }));
};
const hit = (n: number, conversationId = "sa"): MessageMatch => ({
  kind: "session", conversationId, messageId: "m" + n, preview: "命中 " + n,
});
const cursor = { kind: "session", messageId: "m16", createdAt: "16" };
beforeEach(() => {
  invalidateFiles();
  dispatch.mockReset().mockImplementation(async cmd => cmd.type === "files.list"
    ? { paths: ["src/main.ts"], truncated: false } : { matches: [] });
  const snapshot = {
    ...useFlowStore.getInitialState().snapshot,
    projects: ["a", "b"].map(id => ({ id, name: id.toUpperCase(), repoPath: "/" + id, isGitRepo: true })),
    worktrees: ["a", "b"].map(id => ({ id: "w" + id, name: "main", branch: "main", projectId: id, path: "/" + id, baseCommit: "HEAD" })),
    agentSessions: ["a", "b"].map(id => ({ id: "s" + id, title: "会话" + id, worktreeId: "w" + id, projectId: id, surface: "chat", providerId: "mock" })),
    installedAgents: Object.keys(AGENT_CATALOG).map(providerId => ({ providerId, installed: false })),
  } as AppStateSnapshot;
  useFlowStore.setState({ snapshot, dispatchCommand: dispatch, selectedWorktreeId: "wa", selectWorktree: vi.fn() });
  useDesk.setState({ open: vi.fn(), layouts: {} });
});
afterEach(() => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useOverlay.setState({ overlay: null });
  useMessageTarget.setState({ target: undefined });
  useActivity.setState({ unread: [] });
});

it("ranks all ten commands in the top three, routes them and explains missing Git", () => {
  render(createElement(Search));
  for (const [name, destination] of Object.entries({
    外观: "appearance", 键盘快捷键: "shortcuts", 源代码管理: "diff", 工作区看板: "workspaceBoard",
    会话中心: "sessionCenter", 资源管理器: "files", 本地服务: "services", "测试与 PR": "delivery", 运行时事件: "events", 主题: "appearance",
  })) {
    query(name);
    const option = options().slice(0, 3).find(o => o.textContent?.includes(name === "主题" ? "外观" : name));
    expect(option, name).toBeTruthy();
    fireEvent.click(option!);
    const overlay = useOverlay.getState().overlay;
    if (overlay?.type === "settings") expect(overlay.page).toBe(destination);
    else if (overlay) expect(overlay.type).toBe(destination);
    else expect(useDesk.getState().prefs.panel).toBe(destination);
  }
  act(() => useFlowStore.setState({ selectedWorktreeId: undefined }));
  query("测试与 PR");
  expect(options()[0].getAttribute("aria-disabled")).toBe("true");
  expect(options()[0].textContent).toContain("请先选择工作区");
});

it("shows all settings sections before providers, and expands named providers", () => {
  render(createElement(Search, { initialQuery: "设置" }));
  expect(options()[0].textContent).toContain("外观");
  expect(options()[1].textContent).toContain("键盘快捷键");
  expect(options()).toHaveLength(pages.length + 1);
  expect(screen.queryByText("Codex 设置")).toBeNull();
  fireEvent.click(screen.getByText("智能体提供方设置"));
  expect(screen.getByText("Codex 设置")).toBeTruthy();
  query("Codex");
  expect(options()[0].textContent).toContain("Codex 设置");
  fireEvent.click(options()[0]);
  expect(useOverlay.getState().overlay).toEqual({ type: "settings", agent: "codex" });
});

it.each([
  ["待处理", "attention"], ["待回应", "attention"], ["未读", "unread"],
    ["异常", "exception"], ["近期动态", "activity"],
  ["草稿", "hasDraft"], ["有草稿", "hasDraft"],
  ["待决策", "attention", "待决策"], ["待审批", "attention", "待审批"], ["待回答", "attention", "待回答"],
])("opens %s in the selected project without turning the status into a title query", (word, filter, requestStatus?: string) => {
  render(createElement(Search));
  range("B");
  query("  " + word + " ");
  expect(options()[0].textContent).toContain("会话中心");
  expect(options()[0].textContent).toContain("B · " + word);
  if (word === "草稿") expect(options().some(row => row.textContent?.includes("设置"))).toBe(true);
  fireEvent.keyDown(field(), { key: "Enter" });
  expect(useOverlay.getState().overlay).toEqual({ type: "sessionCenter", saved: {
    scope: "b", query: "", agent: "", surface: "", filter, ...(requestStatus ? { requestStatus } : {}),
  } });
});

it("keeps exact title and message hits selectable after the scoped status action", async () => {
  const snap = useFlowStore.getState().snapshot;
  act(() => useFlowStore.setState({ snapshot: { ...snap,
    agentSessions: snap.agentSessions.map(s => ({ ...s, title: "待决策" })),
  } }));
  dispatch.mockResolvedValue({ matches: ["sa", "sb"].map((id, i) => ({ ...hit(i, id), preview: "发布待决策" })) });
  render(createElement(Search, { range: "wt:wb", initialQuery: "待决策" }));
  fireEvent.keyDown(field(), { key: "ArrowDown" });
  await waitFor(() => expect(options()).toHaveLength(3));
  expect(options()[0].textContent).toContain("B / main · 待决策");
  expect(options()[1].getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(field(), { key: "Enter" });
  expect(useDesk.getState().open).toHaveBeenCalledWith("wb", { kind: "session", id: "sb" });
  fireEvent.click(options()[2]);
  expect(useMessageTarget.getState().target).toMatchObject({
    conversationId: "sb", messageId: "m1", back: { range: "wt:wb", query: "待决策" },
  });
});

it("keeps the worktree on plain, partial and expired session center commands", () => {
  render(createElement(Search, { range: "wt:wb", initialQuery: "会话中心" }));
  for (const word of ["会话中心", "未读 会话", "队列"]) {
    query(word);
    fireEvent.click(screen.getByText("会话中心"));
    expect(useOverlay.getState().overlay).toMatchObject({ type: "sessionCenter", saved: {
      scope: "wt:wb", filter: "all", query: "",
    } });
  }
  query("待审批");
  const snap = useFlowStore.getState().snapshot;
  act(() => useFlowStore.setState({ snapshot: { ...snap, worktrees: [snap.worktrees[0]] } }));
  expect(options()[0].textContent).toContain("筛选范围已移除");
  fireEvent.keyDown(field(), { key: "Enter" });
  expect(useOverlay.getState().overlay).toMatchObject({ type: "sessionCenter", saved: {
    scope: "wt:wb", filter: "attention", requestStatus: "待审批",
  } });
  expect(dispatch).not.toHaveBeenCalled();
});

it("limits main to the chosen project and never opens a foreign file locally", async () => {
  render(createElement(Search, { scope: "workspace", initialQuery: "main" }));
  expect(options()).toHaveLength(2);
  range("B");
  expect(options().map(o => o.textContent)).toHaveLength(1);
  expect(options()[0].textContent).toContain("B / main");
  range("全部项目");
  expect(options()).toHaveLength(2);
  range("B / main");
  fireEvent.click(screen.getByText("文件"));
  expect(dispatch).not.toHaveBeenCalled();
  range("A");
  expect((await screen.findByTitle("src/main.ts")).textContent).toContain("A / main");
  expect(dispatch.mock.calls[0][0].worktreeId).toBe("wa");
});

function Switcher() {
  const overlay = useOverlay(s => s.overlay);
  if (overlay?.type === "search") return createElement(Search, { ...overlay, initialQuery: overlay.query });
  return createElement(SessionCenter, { ...(overlay?.type === "sessionCenter" ? overlay : {}), Editor: () => null });
}

it.each(["b", "wt:wb", "removed", "wt:removed"])("keeps empty or removed scope %s out of other projects' unread sessions", scope => {
  useActivity.setState({ unread: ["sa"] });
  useOverlay.setState({ overlay: { type: "search", query: "未读", range: scope } });
  render(createElement(Switcher));
  fireEvent.keyDown(field(), { key: "Enter" });
  expect((screen.getByLabelText("按项目筛选会话") as HTMLSelectElement).value).toBe(scope);
  expect((screen.getByLabelText("搜索会话") as HTMLInputElement).value).toBe("");
  expect(screen.getByRole("button", { name: /^未读/ }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByRole("button", { name: /^打开会话 / })).toBeNull();
  expect(screen.queryByText("结果标为已读")).toBeNull();
  expect(useActivity.getState().unread).toEqual(["sa"]);
});

it("restores Session Center filters, switches 1 to 2 and sends the tree with the project", async () => {
  dispatch.mockResolvedValue({ matches: [hit(1), hit(2, "sb")] });
  render(createElement(Switcher));
  const select = () => screen.getByLabelText("按项目筛选会话") as HTMLSelectElement;
  const search = () => screen.getByLabelText("搜索会话") as HTMLInputElement;
  fireEvent.change(select(), { target: { value: "a" } });
  fireEvent.change(search(), { target: { value: "命中" } });
  fireEvent.click(screen.getByText("在当前范围搜历史"));
  await screen.findByText("命中");
  expect(options()).toHaveLength(1);
  expect(dispatch.mock.calls[0][0].projectId).toBe("a");
  range("全部项目");
  await waitFor(() => expect(options()).toHaveLength(2));
  fireEvent.keyDown(field(), { key: "Escape" });
  expect(select().value).toBe("a");
  expect(search().value).toBe("命中");
  fireEvent.change(select(), { target: { value: "wt:wb" } });
  fireEvent.click(screen.getByText("在当前范围搜历史"));
  await screen.findByText("命中");
  expect(dispatch.mock.calls.at(-1)![0]).toMatchObject({ projectId: "b", worktreeId: "wb" });
  fireEvent.click(screen.getByText("返回会话中心"));
  fireEvent.click(screen.getByText("搜全部"));
  await waitFor(() => expect(options()).toHaveLength(2));
});

function Original() {
  const [find, setFind] = useState(false);
  return createElement(Timeline, { find, setFind, messages: [{ sessionId: "sa", id: "m1", content: "命中 1 原文",
    role: "user", source: "chat", createdAt: new Date().toISOString(), status: "completed", toolEvents: [] } as DisplayMessage] });
}

it("appends 40+15, opens message 1 and restores its selection, then resets the cursor", async () => {
  dispatch.mockResolvedValueOnce({ matches: Array.from({ length: 40 }, (_, i) => hit(55 - i)), nextCursor: cursor })
    .mockResolvedValueOnce({ matches: Array.from({ length: 15 }, (_, i) => hit(15 - i)) })
    .mockResolvedValueOnce({ matches: [] });
  const menu = render(createElement(Search, { scope: "chats", initialQuery: "命中" }));
  fireEvent.click(await screen.findByText("加载更早的历史消息"));
  await waitFor(() => expect(options()).toHaveLength(55));
  expect(dispatch.mock.calls[1][0].cursor).toEqual(cursor);
  fireEvent.click(options()[54]);
  expect(useMessageTarget.getState().target?.messageId).toBe("m1");
  menu.unmount();
  const original = render(createElement(Original));
  fireEvent.click(await screen.findByText("返回搜索结果"));
  original.unmount();
  render(createElement(Switcher));
  expect(options()[54].getAttribute("aria-selected")).toBe("true");
  query("别的词");
  await waitFor(() => expect(dispatch).toHaveBeenCalledTimes(3));
  expect(dispatch.mock.calls[2][0].cursor).toBeUndefined();
  expect(screen.queryByRole("option")).toBeNull();
});

it("discards late page replies after changing project", async () => {
  const pending = deferred<{ matches: MessageMatch[] }>();
  dispatch.mockResolvedValueOnce({ matches: [hit(1)], nextCursor: cursor }).mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ matches: [hit(2, "sb")] });
  render(createElement(Search, { scope: "chats", initialQuery: "命中" }));
  fireEvent.click(await screen.findByText("加载更早的历史消息"));
  range("B");
  await screen.findByText("命中");
  expect(dispatch.mock.calls[1][1].aborted).toBe(true);
  await act(async () => pending.resolve({ matches: [hit(9, "sb")] }));
  expect(options()).toHaveLength(1);
  expect(options()[0].textContent).toContain("命中 2");
});

it("preflights the selected definition and preserves hash paths and line suffixes", async () => {
  expect(symbolQuery("file#name.ts")).toBeUndefined();
  expect(symbolQuery("#name.ts")).toBeUndefined();
  expect(symbolQuery("file.ts#L4")).toBeUndefined();
  dispatch.mockImplementation(async cmd => cmd.type === "files.list" ? { paths: [], truncated: false } :
    cmd.type === "files.symbols" ? { matches: ["a.ts", "b.tsx"].map(path =>
      ({ path, line: 3, column: 17, name: "nextJob", kind: "函数" })) } : { readable: true });
  render(createElement(Search, { initialQuery: "#nextJob" }));
  await screen.findByTitle("b.tsx:3:17");
  fireEvent.keyDown(field(), { key: "ArrowDown" });
  await act(async () => { fireEvent.keyDown(field(), { key: "Enter" }); });
  expect(dispatch.mock.calls.at(-1)![0]).toMatchObject({ type: "files.checkOpen", worktreeId: "wa", path: "b.tsx" });
  expect(useDesk.getState().open).toHaveBeenCalledWith("wa", expect.objectContaining({
    path: "b.tsx", line: 3, selection: { column: 17, length: 0 },
  }));
});

it("cancels definition lookup, ignores stale replies and offers real content search", async () => {
  const pending = deferred<unknown>();
  dispatch.mockImplementation(async cmd => cmd.type === "files.list" ? { paths: [], truncated: false } :
    cmd.type === "files.search" ? { matches: [{ path: "body.ts", line: 4, preview: "other" }] } :
    cmd.query === "first" ? pending.promise : Promise.reject(new Error("offline")));
  render(createElement(Search, { initialQuery: "#first" }));
  await waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
  query("#other");
  fireEvent.click(await screen.findByText("改搜正文"));
  await screen.findByTitle("body.ts:4");
  expect(dispatch.mock.calls[1][1].aborted).toBe(true);
  await act(async () => pending.resolve({ matches: [{ name: "first", path: "old.ts", line: 1 }] }));
  expect(screen.queryByTitle("old.ts:1")).toBeNull();
});
