// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentSessionRecord, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { useBuffers, useDesk } from "./desk";
import { useOverlay } from "./actions";
import { Composer } from "./Composer";
import { Search } from "./Search";
import { NewTabMenu } from "./NewTabMenu";
import { Explorer } from "./Explorer";
import { emptyLayout } from "./tabs";
import Reply from "./Reply";
import { Editor } from "./Editor";
import { activeEditors } from "./fileRename";
import { invalidateFiles } from "./fileCache";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const wt = { id: "tree", path: "D:/demo", baseCommit: "NONE" } as WorktreeRecord;
const other = { ...wt, id: "other", path: "D:/other" };
const chat = { id: "local-chat", status: "idle", policy: "worktree_write", providerId: "codex", worktreeId: wt.id } as AgentSessionRecord;
const dispatch = vi.fn();
const list = { paths: ["lib/queue.ts", "src/queue.ts", "src/my file.ts"], truncated: false };
const open = vi.fn();
const enter = (element: Element) => fireEvent.keyDown(element, { key: "Enter" });
beforeEach(() => {
  invalidateFiles();
  open.mockReset();
  dispatch.mockReset().mockResolvedValue(list);
  useFlowStore.setState({ connected: true, dispatchCommand: dispatch, selectedWorktreeId: wt.id, selectWorktree: vi.fn(),
    snapshot: { ...useFlowStore.getInitialState().snapshot, worktrees: [wt, other] } });
  useDesk.setState({ open, layouts: { tree: { ...emptyLayout(),
    closed: [{ kind: "file", path: "src/queue.ts", id: "file:src/queue.ts" }] } } });
  useBuffers.setState({ prompts: {}, files: {} });
});
afterEach(() => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useOverlay.setState({ overlay: null });
});

it("holds the draft while searching and consumes only the first Enter for completion", async () => {
  const pending = deferred<typeof list>();
  dispatch.mockReturnValueOnce(pending.promise);
  render(createElement(Composer, { wt, chat, focused: true }));
  const field = screen.getByLabelText("聊天输入框") as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "@queue" } });
  await screen.findByText("正在查找文件…");
  for (const key of [{ key: "Tab" }, { key: "Enter" }, { key: "Enter", ctrlKey: true }]) {
    expect(fireEvent.keyDown(field, key)).toBe(false);
  }
  expect(fireEvent.keyDown(field, { key: "Enter", shiftKey: true })).toBe(true);
  fireEvent.keyDown(field, { key: "Enter", isComposing: true, keyCode: 229 });
  expect(field.value).toBe("@queue");
  expect(document.activeElement).toBe(field);
  expect(dispatch).toHaveBeenCalledTimes(1);
  await act(async () => pending.resolve(list));
  expect(screen.getAllByRole("option")[0].textContent).toBe("src/queue.ts");
  enter(field);
  expect(field.value).toBe("@src/queue.ts ");
  expect(dispatch).toHaveBeenCalledTimes(1);
  await act(async () => { enter(field); });
  expect(dispatch.mock.calls[1][0]).toMatchObject({ type: "session.send", prompt: "@src/queue.ts" });
});

it("narrows directories and replaces an entire spaced path while retaining the location", async () => {
  render(createElement(Composer, { wt, chat, focused: true }));
  const field = screen.getByLabelText("聊天输入框") as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "看 @" } });
  fireEvent.click(await screen.findByText("src/"));
  expect(field.value).toBe("看 @src/");
  expect(screen.queryByText("lib/queue.ts")).toBeNull();
  fireEvent.change(field, { target: { value: "看 @src/my " } });
  expect(screen.getByText("src/my file.ts")).toBeTruthy();
  fireEvent.change(field, { target: { value: "看 @src/my file.ts:4:9" } });
  enter(field);
  expect(field.value).toBe('看 @"src/my file.ts":4:9 ');
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("keeps the selected failure local and opens a different result after validation", async () => {
  dispatch.mockResolvedValueOnce(list).mockRejectedValueOnce(new Error("ENOENT")).mockResolvedValueOnce({ file: {} });
  render(createElement(Search, { scope: "files", initialQuery: "queue:4:9" }));
  const field = screen.getByLabelText("搜索内容") as HTMLInputElement;
  await screen.findByTitle("src/queue.ts:4:9");
  enter(field);
  await screen.findByText(/文件已删除或移动/);
  expect(open).not.toHaveBeenCalled();
  expect(field.value).toBe("queue:4:9");
  expect(screen.getByTitle("src/queue.ts:4:9").getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(field, { key: "ArrowDown" });
  await act(async () => { enter(field); });
  expect(open).toHaveBeenCalledWith("tree", expect.objectContaining({ path: "lib/queue.ts", line: 4, selection: { column: 9, length: 0 } }));
});

it.each(["Escape", "switch", "query"])("ignores late reads after %s", async action => {
  const pending = deferred<unknown>();
  dispatch.mockResolvedValueOnce(list).mockReturnValueOnce(pending.promise);
  render(createElement(Search, { scope: "files", initialQuery: "queue" }));
  const field = screen.getByLabelText("搜索内容");
  await screen.findByTitle("src/queue.ts");
  enter(field);
  if (action === "Escape") fireEvent.keyDown(field, { key: "Escape" });
  if (action === "switch") act(() => useFlowStore.setState({ selectedWorktreeId: other.id }));
  if (action === "query") fireEvent.change(field, { target: { value: "other" } });
  await act(async () => pending.resolve({ file: {} }));
  expect(open).not.toHaveBeenCalled();
});

it("shares one listing across 35 opens, refreshes changes without collapsing the explorer", async () => {
  const tree = render(createElement(Explorer, { wt, refresh: 0 }));
  fireEvent.click(await screen.findByTitle("src"));
  for (let i = 0; i < 35; i++) {
    const menu = render(createElement(Search, { scope: "files", initialQuery: "queue" }));
    expect(screen.getByTitle("lib/queue.ts").role).toBe("option");
    menu.unmount();
  }
  expect(dispatch).toHaveBeenCalledTimes(1);
  dispatch.mockResolvedValue({ ...list, paths: ["src/new.ts"] });
  act(() => invalidateFiles(wt.id));
  await screen.findByTitle("src/new.ts");
  expect(screen.queryByTitle("src/queue.ts")).toBeNull();
  dispatch.mockResolvedValue({ ...list, paths: ["src/renamed.ts"] });
  fireEvent.focus(window);
  await waitFor(() => expect(screen.getByTitle("src/renamed.ts")).toBeTruthy());
  tree.unmount();
});

it("cancels an outstanding mention with Esc without sending or losing focus", async () => {
  const pending = deferred<typeof list>();
  dispatch.mockReturnValueOnce(pending.promise);
  render(createElement(Composer, { wt, chat, focused: true }));
  const field = screen.getByLabelText("聊天输入框") as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "@src/" } });
  await screen.findByText("正在查找文件…");
  fireEvent.keyDown(field, { key: "Escape" });
  await act(async () => pending.resolve(list));
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(field.value).toBe("@src/");
  expect(document.activeElement).toBe(field);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("drops old keyword and worktree replies even if the transport ignores cancellation", async () => {
  const first = deferred<typeof list>();
  const second = deferred<typeof list>();
  const page = { paths: [], truncated: true };
  dispatch.mockImplementation(async cmd => {
    if (cmd.type === "files.list") return page;
    if (cmd.worktreeId === "other") return { paths: ["other/second.ts"], truncated: false };
    return cmd.query === "first" ? first.promise : second.promise;
  });
  render(createElement(Search, { scope: "files", initialQuery: "first" }));
  await waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
  fireEvent.change(screen.getByLabelText("搜索内容"), { target: { value: "second" } });
  await waitFor(() => expect(dispatch).toHaveBeenCalledTimes(3));
  expect(dispatch.mock.calls[1][1].aborted).toBe(true);
  act(() => useFlowStore.setState({ selectedWorktreeId: other.id }));
  await screen.findByTitle("other/second.ts");
  expect(dispatch.mock.calls[2][1].aborted).toBe(true);
  expect(dispatch.mock.calls.at(-1)![0].recent).toEqual([]);
  await act(async () => {
    first.resolve({ ...list, paths: ["first.ts"] });
    second.resolve({ ...list, paths: ["second.ts"] });
  });
  expect(screen.getAllByRole("option").map(item => item.title)).toEqual(["other/second.ts"]);
});

it("retries the same deleted result, retaining its location", async () => {
  dispatch.mockResolvedValueOnce(list).mockRejectedValueOnce(new Error("ENOENT")).mockResolvedValueOnce({ file: {} });
  render(createElement(Search, { scope: "files", initialQuery: "queue:4:9" }));
  fireEvent.click(await screen.findByTitle("src/queue.ts:4:9"));
  fireEvent.click(await screen.findByText("重试"));
  await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  expect(dispatch.mock.calls[2][0]).toEqual(dispatch.mock.calls[1][0]);
  expect(open).toHaveBeenCalledWith(wt.id, expect.objectContaining({ line: 4, selection: { column: 9, length: 0 } }));
});

it("routes both Markdown syntaxes and quick open to the dirty document in its original pane", async () => {
  const path = "src/queue.ts", id = "file:" + path, key = "tree:" + id;
  const tab = { id, kind: "file" as const, path };
  const disk = { path, version: "base", text: "disk" };
  const draft = { ...disk, text: "1\n2\n3\nabcdefgh12345" };
  useBuffers.setState({ files: { [key]: draft } });
  useDesk.setState({ open: useDesk.getInitialState().open, layouts: { tree: {
    ...emptyLayout(), focused: 0, groups: [
      { active: "other", tabs: [{ id: "other", kind: "session" }] },
      { active: id, tabs: [tab] },
    ],
  } } });
  dispatch.mockImplementation(async cmd => cmd.type === "files.list" ? list : { file: disk });
  const view = render(createElement(Search, { scope: "files", initialQuery: path + ":4:9" }));
  fireEvent.click(await screen.findByTitle(path + ":4:9"));
  await waitFor(() => expect(useDesk.getState().layouts.tree.focused).toBe(1));
  view.unmount();
  function ActiveEditor() {
    const file = useDesk(s => s.layouts.tree.groups[1].tabs[0]);
    // happy-dom dispatches selectionchange synchronously inside focus().
    // Check the real CodeMirror selection independently of DOM focus.
    return file.kind === "file" ? createElement(Editor, { wt, tab: file, focused: false }) : null;
  }
  render(createElement(ActiveEditor));
  render(createElement(Reply, { wt, path: "docs/notes.md",
    content: "[行首](../src/queue.ts:4) [冒号](../src/queue.ts:4:9) [片段](../src/queue.ts#L4C9)" }));
  const position = () => (activeEditors.get(key)?.()?.state as { selection?: { ranges: { anchor: number }[] } })?.selection?.ranges[0].anchor;
  await waitFor(() => expect(position()).toBe(14));
  for (const label of ["冒号", "片段"]) {
    fireEvent.click(screen.getByText("行首"));
    await waitFor(() => expect(position()).toBe(6));
    fireEvent.click(screen.getByText(label));
    await waitFor(() => expect(position()).toBe(14));
  }
  expect(useBuffers.getState().files[key].text).toBe(draft.text);
  expect(useDesk.getState().layouts.tree.groups.flatMap(group => group.tabs)).toHaveLength(2);
});

it("preflights an unlisted new-tab file and keeps the invoking pane on retry", async () => {
  useDesk.setState({ layouts: { tree: { ...emptyLayout(), groups: [
    { active: "a", tabs: [{ kind: "session", id: "a" }] },
    { active: "b", tabs: [{ kind: "session", id: "b" }] },
  ] } } });
  dispatch.mockResolvedValueOnce({ paths: [], truncated: true })
    .mockResolvedValueOnce({ paths: ["zz/end.ts"], truncated: false })
    .mockRejectedValueOnce(new Error("ENOENT")).mockResolvedValueOnce({ file: {} });
  render(createElement(NewTabMenu, { wt, index: 1, children: null }));
  fireEvent.click(screen.getByLabelText("新标签页"));
  const field = await screen.findByLabelText("搜索标签、文件或网址");
  fireEvent.change(field, { target: { value: "zz/end.ts:4:9" } });
  await screen.findByText("zz/end.ts:4:9");
  enter(field);
  await screen.findByText(/文件已删除或移动/);
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("重试"));
  await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  expect(useDesk.getState().layouts.tree.focused).toBe(1);
  expect(open).toHaveBeenCalledWith(wt.id, expect.objectContaining({ path: "zz/end.ts", line: 4, selection: { column: 9, length: 0 } }));
});
