// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { FlowCommand, TreeStatus, WorktreeDiffSnapshot, WorktreeRecord } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../store/useFlowStore";
import { GitCommit } from "./GitCommit";
import { useCommitDrafts } from "./commitDraft";
import DiffReview from "./DiffReview";
import { WorkingChanges } from "./Inspector";
import { useReviews } from "./review";
import { useBuffers } from "./desk";
import { detachReview } from "./detachedReview";
import { CleanupPreview } from "./integration/CleanupPreview";

const wt = { id: "a", projectId: "proj", branch: "a", path: "/a", status: "ready" } as WorktreeRecord;
const second = { ...wt, id: "b", branch: "b", path: "/b" };
const target = { ...wt, id: "main", branch: "main", path: "/main", isMainCheckout: true };
const file = "src/a.ts";
const patch = "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-first\n+changed\n@@ -20 +20 @@\n-end\n+last";
const diff: WorktreeDiffSnapshot = {
  worktreeId: wt.id, branch: wt.branch, headCommit: "ab12", baseCommit: "ab10", capturedAt: "now", isClean: false,
  changedFiles: [{ path: file, status: "M", additions: 2, deletions: 2 }], unifiedDiff: patch,
};
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const dispatchMock = (fn: (cmd: FlowCommand) => Promise<unknown>) => {
  const dispatch = vi.fn(fn);
  useFlowStore.setState({ dispatchCommand: dispatch as FlowUiState["dispatchCommand"] });
  return dispatch;
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  useCommitDrafts.setState({}, true);
  useBuffers.setState(useBuffers.getInitialState(), true);
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useReviews.setState({ notes: [] });
});

it("isolates drafts through cancel, panel switch and failure, clearing only on success or discard", async () => {
  let fail = true;
  const dismiss = vi.fn();
  dispatchMock(async cmd => {
    if (cmd.type === "worktree.index") return { revision: "v", branch: cmd.worktreeId,
      files: [{ path: file, status: "M", staged: true, unstaged: true }],
      stagedDiff: "+index", unstagedDiff: "-index\n+disk" };
    if (fail) throw new Error("提交失败");
    return { branch: "a", commitSha: "12345678" };
  });
  const dialog = (tree: WorktreeRecord) => createElement(GitCommit, { wt: tree, dismiss });
  const input = () => screen.getByLabelText("提交说明") as HTMLTextAreaElement;
  const view = render(dialog(wt));
  await screen.findByText("+disk");
  expect(screen.getByText("+index")).toBeTruthy();
  expect(button("暂存 " + file).disabled && button("取消暂存 " + file).disabled).toBe(true);
  fireEvent.change(input(), { target: { value: "one" } });
  fireEvent.click(screen.getByText("关闭"));
  expect(dismiss).toHaveBeenCalledOnce();
  view.unmount();
  const other = render(dialog(second));
  expect(input().value).toBe("");
  fireEvent.change(input(), { target: { value: "two" } });
  other.rerender(dialog(wt));
  expect(input().value).toBe("one");
  fireEvent.click(await screen.findByText("提交到本地 (1)"));
  await screen.findByText("提交失败");
  other.rerender(dialog(second));
  expect(input().value).toBe("two");
  other.rerender(dialog(wt));
  expect(input().value).toBe("one");
  fail = false;
  fireEvent.click(await screen.findByText("提交到本地 (1)"));
  await waitFor(() => expect(dismiss).toHaveBeenCalledTimes(2));
  other.rerender(dialog(second));
  expect(input().value).toBe("two");
  fireEvent.click(button("丢弃草稿"));
  other.rerender(dialog(wt));
  expect(input().value).toBe("");
  other.rerender(dialog(second));
  expect(input().value).toBe("");
});

it("moves between actual hunks, retaining the active header and anchored comment across layouts", () => {
  useFlowStore.setState({ activeDiff: diff });
  useReviews.setState({ notes: [{ wtId: wt.id, path: file, id: "n", text: "评审意见", excerpt: "last",
    revision: 1, from: 20, to: 20, side: "after" }] });
  render(createElement(DiffReview, { wt, path: file, focused: true }));
  expect(button("上一处改动").disabled).toBe(true);
  fireEvent.click(button("下一处改动"));
  fireEvent.click(button("并排对照"));
  expect(screen.getByText("@@ -20 +20 @@").getAttribute("aria-current")).toBe("step");
  expect(screen.getByRole("status").textContent).toBe("2 / 2");
  expect(screen.getByText("评审意见")).toBeTruthy();
  expect(button("下一处改动").disabled).toBe(true);
  fireEvent.click(button("统一差异"));
  fireEvent.click(button("上一处改动"));
  expect(screen.getByRole("status").textContent).toBe("1 / 2");
  act(() => useFlowStore.setState({ activeDiff: { ...diff, unifiedDiff: patch.split("\n@@ -20")[0] } }));
  expect(button("上一处改动").disabled && button("下一处改动").disabled).toBe(true);
});

it("narrows 100 same-named files without changing the original selection or dispatching Git commands", () => {
  const changedFiles = Array.from({ length: 100 }, (_, i) => ({ ...diff.changedFiles[0], path: "src/" + i + "/a.ts" }));
  const dispatch = dispatchMock(async () => ({}));
  useFlowStore.setState({ activeDiff: { ...diff, changedFiles } });
  render(createElement(WorkingChanges, { wt, viewBranch: vi.fn() }));
  fireEvent.click(screen.getByTitle("src/3/a.ts"));
  const input = screen.getByLabelText("筛选变更路径");
  fireEvent.change(input, { target: { value: "SRC\\79 a.ts" } });
  expect(screen.getByRole("status").textContent).toBe("1 / 100");
  expect(screen.getByTitle("src/79/a.ts").getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("全部更改 (100)")).toBeTruthy();
  fireEvent.change(input, { target: { value: "unknown" } });
  expect(screen.queryByText("对照与评审")).toBeNull();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.getByTitle("src/3/a.ts").getAttribute("aria-pressed")).toBe("true");
  expect(dispatch).not.toHaveBeenCalled();
});

it("shows a strictly read-only checklist and rechecks unsaved buffers", async () => {
  const trees = [target, wt, second, ...["busy", "unknown", "dirty"].map(id => ({ ...wt, id, branch: id }))];
  useFlowStore.setState(s => ({ snapshot: { ...s.snapshot, worktrees: trees } }));
  const statuses = trees.map(t => ({ worktreeId: t.id, head: "abcd", branch: t.branch, ahead: 0, dirty: t.id === "dirty" ? 1 : 0,
    busy: t.id === "busy" ? "执行中" : undefined, error: t.id === "unknown" ? "状态未知" : undefined,
    cleanup: t === second ? { blocker: "未推送" } : { remote: "origin/main" } } as TreeStatus));
  const dispatch = dispatchMock(async () => ({ target: statuses[0], trees: statuses, local: [] }));
  render(createElement(CleanupPreview, { target, trees, close: vi.fn() }));
  await screen.findByText(/可复核移除 1 棵/);
  for (const reason of ["主工作树", "执行中", "状态未知", "未推送", "未提交文件"]) expect(screen.getByText(new RegExp(reason))).toBeTruthy();
  act(() => useBuffers.getState().setFile("a:tab", { path: file, text: "edit", version: "v" }));
  expect(screen.getByText(/可复核移除 0 棵/)).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(dispatch.mock.calls).toEqual([[{ type: "worktree.catalog", worktreeId: "main", cleanup: true }]]);
});

it("pins one immutable file version, ignores duplicate opens and restores on close", async () => {
  let close!: () => void;
  const open = vi.fn(() => new Promise<void>(resolve => { close = resolve; }));
  vi.stubGlobal("flowDesktop", { openReviewWindow: open });
  useFlowStore.setState({ selectedWorktreeId: wt.id, activeDiff: { ...diff, unifiedDiff: patch + "\ndiff --git a/b b/b\n+private" } });
  const original = render(createElement(DiffReview, { wt, path: file, focused: true }));
  fireEvent.click(button("下一处改动"));
  fireEvent.click(button("并排对照"));
  let task!: Promise<void>;
  act(() => { task = detachReview(wt.id, file); });
  expect(screen.getByText(/正在独立窗口只读评审/)).toBeTruthy();
  original.unmount();
  await detachReview(wt.id, file);
  useFlowStore.setState({ selectedWorktreeId: second.id, activeDiff: { ...diff, worktreeId: second.id } });
  expect(open).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ worktreeId: "a", head: "ab12", path: file, patch }));
  close();
  await task;
  await detachReview(wt.id, file);
  expect(open).toHaveBeenCalledOnce();
  useFlowStore.setState({ selectedWorktreeId: wt.id, activeDiff: diff });
  render(createElement(DiffReview, { wt, path: file, focused: true }));
  expect(screen.getByRole("status").textContent).toBe("2 / 2");
  expect(button("并排对照").getAttribute("aria-pressed")).toBe("true");
});
