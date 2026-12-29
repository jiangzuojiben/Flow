// @vitest-environment happy-dom
import { createElement } from "react";
import { EditorState } from "@codemirror/state";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AppStateSnapshot, FlowCommand } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../store/useFlowStore";
import { selected } from "./actions";
import { ContentSearch } from "./ContentSearch";
import { useDesk } from "./desk";
import { directoryTerminal } from "./directoryTerminal";
import { Explorer } from "./Explorer";
import { invalidateFiles } from "./fileCache";
import { keyboardHit, showKeyboardHit } from "./keyboardHit";
import { searchRequests } from "./searchSelection";
import { emptyLayout, openTab } from "./tabs";

const path = "src/lib/a.ts";
const matches = [1, 13].map(column => ({ path, column, line: 2, matchLength: 11, fileVersion: "v",
  preview: "recordName_ recordName_", previewOffset: column - 1 }));
const old = { id: "old", worktreeId: "a", cwd: "/a", createdAt: "then", status: "running" };
const fresh = { ...old, id: "new", cwd: "/a/my dir & echo test", createdAt: "now" };
function setup(dispatch: (cmd: FlowCommand, signal?: AbortSignal) => Promise<unknown>) {
  const snapshot = { ...useFlowStore.getInitialState().snapshot, terminals: [old],
    projects: ["a", "b"].map(id => ({ id, name: id, repoPath: "/" + id })),
    worktrees: ["a", "b"].map(id => ({ id, name: id, projectId: id, path: "/" + id, branch: "main" })),
  } as AppStateSnapshot;
  useFlowStore.setState({ snapshot, connected: true, selectedWorktreeId: "a", selectedProjectId: "a",
    dispatchCommand: dispatch as FlowUiState["dispatchCommand"] });
  useDesk.setState({ layouts: { a: openTab(emptyLayout(), { kind: "terminal", id: old.id }) } });
  return snapshot;
}
const panel = (wtId = "a") => createElement(ContentSearch, { wtId, refresh: 0 });
const query = () => screen.getByLabelText("搜索文件内容") as HTMLInputElement;
const change = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const key = (field: HTMLElement, key: string) => fireEvent.keyDown(field, { key });
const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".match-row")];
const row = (path: string) => screen.getByTitle(path, { exact: true });
afterEach(() => {
  cleanup();
  invalidateFiles();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  localStorage.clear();
});

it("keeps a scoped search and hit across panel switches, removes it with the workspace and respects IME", async () => {
  const snapshot = setup(async () => ({ matches, truncated: false }));
  const view = render(panel());
  change(query(), "recordName_");
  fireEvent.click(screen.getByLabelText("区分大小写"));
  fireEvent.click(screen.getByLabelText("筛选搜索路径"));
  change(screen.getByLabelText("包含路径"), "src/**");
  change(screen.getByLabelText("排除路径"), "*.test.ts");
  await waitFor(() => expect(rows()).toHaveLength(2));
  query().focus();
  fireEvent.keyDown(query(), { key: "Enter", isComposing: true });
  expect(selected().tab?.id).toBe(old.id);
  key(query(), "ArrowDown");
  key(query(), "ArrowDown");
  key(query(), "ArrowUp");
  expect(query().getAttribute("aria-activedescendant")).toBe(rows()[0].id);
  const firstId = rows()[0].id;
  key(query(), "ArrowDown");
  expect(query().getAttribute("aria-activedescendant")).not.toBe(firstId);
  expect(query().getAttribute("aria-activedescendant")).toBe(rows()[1].id);
  key(query(), "Enter");
  expect(document.activeElement).toBe(query());
  const tab = selected().tab;
  if (tab?.kind !== "file" || !tab.selection) throw new Error("缺少选区");
  expect(tab.selection).toMatchObject({ column: 13, length: 11 });
  expect(searchRequests.get(tab.selection)?.keepFocus).toBe(true);
  fireEvent.click(rows()[1]);
  expect(selected().tab).toEqual(tab);
  view.rerender(createElement("div", null, "Git"));
  view.rerender(panel("b"));
  expect(query().value).toBe("");
  key(query(), "Enter");
  expect(rows()).toHaveLength(0);
  view.rerender(panel());
  expect(query().value).toBe("recordName_");
  expect(screen.getByLabelText("区分大小写").getAttribute("aria-pressed")).toBe("true");
  expect((screen.getByLabelText("包含路径") as HTMLInputElement).value).toBe("src/**");
  expect((screen.getByLabelText("排除路径") as HTMLInputElement).value).toBe("*.test.ts");
  await waitFor(() => expect(rows()[1]?.getAttribute("aria-selected")).toBe("true"));
  fireEvent.click(screen.getByLabelText("清空搜索"));
  expect(rows()).toHaveLength(0);
  expect((screen.getByLabelText("排除路径") as HTMLInputElement).value).toBe("");
  expect(screen.getByLabelText("区分大小写").getAttribute("aria-pressed")).toBe("false");
  change(query(), "private");
  view.unmount();
  useFlowStore.setState({ snapshot: { ...snapshot, worktrees: [] } });
  useFlowStore.setState({ snapshot });
  render(panel());
  expect(query().value).toBe("");
});

it("marks the exact verified keyboard range in an unfocused editor and clears it on the next selection", () => {
  const state = EditorState.create({ doc: matches[0].preview, extensions: [keyboardHit] });
  const selected = state.update({ selection: { anchor: 12, head: 23 }, effects: showKeyboardHit.of(true) }).state;
  const mark = selected.field(keyboardHit).iter();
  expect([mark.from, mark.to]).toEqual([12, 23]);
  expect(selected.update({ selection: { anchor: 0 } }).state.field(keyboardHit).size).toBe(0);
});

it("uses an exact index result to reveal the active file beyond the truncated explorer listing", async () => {
  const wt = setup(async cmd => {
    if (cmd.type === "files.list") return { paths: ["a.ts"], directories: [], truncated: true };
    if (cmd.type === "files.find" && cmd.query === path) return { paths: [path], truncated: false };
    return { paths: [], truncated: false };
  }).worktrees[0];
  useDesk.getState().open("a", { kind: "file", id: "file:" + path, path });
  render(createElement(Explorer, { wt, refresh: 0 }));
  expect((await screen.findByTitle(path)).getAttribute("aria-current")).toBe("true");
});

it("ignores decoded late pages after cancel or edit, and restores an active later page", async () => {
  let release!: () => void;
  let pending: AbortSignal | undefined;
  let hold = true;
  setup(async (cmd, signal) => {
    if (cmd.type !== "files.search") throw new Error(cmd.type);
    if (cmd.query === "new") return { matches: [], truncated: false };
    if (!cmd.cursor) return { matches: matches.slice(0, 1), nextCursor: "next", reason: "limit", truncated: true };
    pending = signal;
    if (hold) await new Promise<void>(done => { release = done; });
    return { matches: matches.slice(1), truncated: false };
  });
  const view = render(panel());
  change(query(), "recordName_");
  fireEvent.click(await screen.findByText("加载更多匹配项"));
  fireEvent.click(screen.getByText("取消加载"));
  expect(pending?.aborted).toBe(true);
  await act(async () => release());
  expect(rows()).toHaveLength(1);
  hold = false;
  fireEvent.click(screen.getByText("加载更多匹配项"));
  await waitFor(() => expect(rows()).toHaveLength(2));
  key(query(), "ArrowUp");
  view.rerender(panel("b"));
  view.rerender(panel());
  await waitFor(() => expect(rows()[1]?.getAttribute("aria-selected")).toBe("true"));
  hold = true;
  change(query(), "other");
  fireEvent.click(await screen.findByText("加载更多匹配项"));
  change(query(), "new");
  expect(pending?.aborted).toBe(true);
  await act(async () => release());
  await screen.findByText("0 个匹配项 · 0 个文件");
  expect(rows()).toHaveLength(0);
});

it("reveals nested files without stealing focus, remembers branches and supports directory actions", async () => {
  const dispatch = vi.fn(async (cmd: FlowCommand) => {
    if (cmd.type === "files.list") return { paths: [path, "test/a.ts"], directories: ["my dir & echo test"], truncated: false };
    if (cmd.type === "terminal.create") return { terminal: fresh };
    return { matches: [], truncated: false };
  });
  const wt = setup(dispatch).worktrees[0];
  const explorer = createElement(Explorer, { wt, refresh: 0 });
  const view = render(explorer);
  const src = await screen.findByTitle("src");
  src.focus();
  key(src, "ArrowRight");
  key(src, "ArrowRight");
  expect(document.activeElement).toBe(row("src/lib"));
  key(row("src/lib"), "ArrowLeft");
  expect(document.activeElement).toBe(src);
  key(src, "ArrowLeft");
  expect(src.getAttribute("aria-expanded")).toBe("false");
  act(() => useDesk.getState().open("a", { kind: "file", id: "file:" + path, path }));
  expect(row(path).getAttribute("aria-current")).toBe("true");
  expect(document.activeElement).toBe(src);
  fireEvent.click(screen.getByLabelText("跟随当前文件"));
  act(() => useDesk.getState().open("a", { kind: "file", id: "file:test/a.ts", path: "test/a.ts" }));
  expect(screen.queryByTitle("test/a.ts")).toBeNull();
  view.rerender(panel());
  view.rerender(explorer);
  expect(row(path)).toBeTruthy();
  expect(screen.queryByTitle("test/a.ts")).toBeNull();
  fireEvent.click(screen.getByLabelText("定位当前文件"));
  expect(row("test/a.ts").getAttribute("aria-current")).toBe("true");
  fireEvent.contextMenu(row("my dir & echo test"));
  fireEvent.click(screen.getByText("在此新建终端"));
  await waitFor(() => expect(selected().tab?.id).toBe(fresh.id));
  const requests = dispatch.mock.calls.map(([cmd]) => cmd).filter(cmd => cmd.type !== "files.list");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ type: "terminal.create", cwd: "my dir & echo test", worktreeId: "a" });
  expect(requests[0]).not.toHaveProperty("command");
  expect(useFlowStore.getState().sessionNotice).toContain(fresh.cwd);
  fireEvent.contextMenu(row("src"));
  fireEvent.click(screen.getByText("在此目录中搜索"));
  expect(useDesk.getState().prefs.panel).toBe("search");
  view.rerender(panel());
  expect((screen.getByLabelText("包含路径") as HTMLInputElement).value).toBe("src/**");
  change(query(), "record");
  await waitFor(() => expect(dispatch.mock.calls.at(-1)?.[0]).toMatchObject({
    type: "files.search", includePattern: "src/**", includeDirectory: "src",
  }));
});

it("invalidates pending terminal activation even across a round trip", async () => {
  let release!: () => void;
  setup(async () => {
    await new Promise<void>(done => { release = done; });
    return { terminal: fresh };
  });
  const action = directoryTerminal("a", "my dir & echo test");
  useFlowStore.setState({ selectedWorktreeId: "b" });
  useFlowStore.setState({ selectedWorktreeId: "a" });
  release();
  await action;
  expect(selected().tab?.id).toBe(old.id);
});

it.each([old, { ...fresh, cwd: "/a" }, { ...fresh, worktreeId: "b" }, { ...fresh, linkedAgentSessionId: "cli" }])(
  "rejects a mismatched directory terminal %j", async terminal => {
    setup(async () => ({ terminal }));
    await expect(directoryTerminal("a", "my dir & echo test")).rejects.toThrow(/归属/);
    expect(selected().tab?.id).toBe(old.id);
  });
