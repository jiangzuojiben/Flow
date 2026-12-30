// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppStateSnapshot } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { closeTab, useOverlay } from "./actions";
import { Dialogs } from "./Dialogs";
import { useBuffers, useDesk } from "./desk";
import { emptyLayout, openTab, type Tab } from "./tabs";

const dispatchCommand = vi.fn(async () => ({}));

function makeSnapshot(status: "idle" | "running" = "idle", surface: "chat" | "cli" = "chat"): AppStateSnapshot {
  return {
    ...useFlowStore.getInitialState().snapshot,
    projects: [{ id: "p1", name: "Flow", repoPath: "/flow", isGitRepo: true, defaultBranch: "main" }],
    worktrees: [{ id: "w1", projectId: "p1", name: "Flow", path: "/flow", branch: "main", isMainCheckout: true }],
    agentSessions: [{
      id: "s1",
      projectId: "p1",
      worktreeId: "w1",
      title: "Codex Chat",
      providerId: "codex",
      surface,
      status,
      updatedAt: new Date().toISOString(),
    }],
  } as AppStateSnapshot;
}

const sessionTab: Tab = { kind: "session", id: "s1" };

beforeEach(() => {
  dispatchCommand.mockReset();
  dispatchCommand.mockResolvedValue({});
  // happy-dom implements showModal/close lightly; stub if absent so Modal mounts cleanly.
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute("open", ""); };
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function close() { this.removeAttribute("open"); };
  }
  useFlowStore.setState({
    ready: true,
    selectedWorktreeId: "w1",
    snapshot: makeSnapshot(),
    dispatchCommand: dispatchCommand as unknown as ReturnType<typeof useFlowStore.getState>["dispatchCommand"],
  });
  useDesk.setState({
    prefs: { ...useDesk.getInitialState().prefs, confirmSessionClose: true },
    layouts: { w1: openTab(emptyLayout(), sessionTab) },
  });
});

afterEach(() => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useOverlay.setState(useOverlay.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
});

it("prompts with Close Tab / Delete Session choices when closing a chat tab and hides without deleting on Close Tab", () => {
  render(createElement(Dialogs));
  act(() => closeTab("w1", sessionTab));
  expect(screen.getByText(/关闭对话“Codex Chat”/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "仅关闭标签页" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "删除会话" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "仅关闭标签页" }));
  expect(dispatchCommand).not.toHaveBeenCalled();
  expect(useOverlay.getState().overlay).toBeNull();
  const layout = useDesk.getState().layouts.w1;
  expect(layout.closed.some(t => t.id === "s1")).toBe(true);
});

it("deletes the session and clears its prompt when choosing Delete Session", async () => {
  useBuffers.getState().setPrompt("s1", { text: "草稿", attachments: [] });
  render(createElement(Dialogs));
  act(() => closeTab("w1", sessionTab));
  fireEvent.click(screen.getByRole("button", { name: "删除会话" }));
  await waitFor(() => expect(dispatchCommand).toHaveBeenCalledWith({ type: "session.delete", sessionId: "s1" }));
  await waitFor(() => expect(useOverlay.getState().overlay).toBeNull());
  expect(useBuffers.getState().prompts.s1).toBeUndefined();
});

it("aborts a running session before deleting when choosing Stop and Delete Session", async () => {
  useFlowStore.setState({ snapshot: makeSnapshot("running", "chat") });
  render(createElement(Dialogs));
  act(() => closeTab("w1", sessionTab));
  expect(screen.getByText("运行中")).toBeTruthy();
  const stopAndDelete = screen.getByRole("button", { name: "停止并删除会话" });
  fireEvent.click(stopAndDelete);
  await waitFor(() => expect(dispatchCommand).toHaveBeenNthCalledWith(1, { type: "session.abort", sessionId: "s1" }));
  await waitFor(() => expect(dispatchCommand).toHaveBeenNthCalledWith(2, { type: "session.delete", sessionId: "s1" }));
});

it("remembers opt-out for idle unpinned sessions while still prompting for pinned/running tabs and skipping on skipConfirm", () => {
  render(createElement(Dialogs));
  act(() => closeTab("w1", sessionTab));
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "仅关闭标签页" }));
  expect(useDesk.getState().prefs.confirmSessionClose).toBe(false);

  // Reopen and close idle unpinned session -> closes directly without modal
  useDesk.setState({ layouts: { w1: openTab(emptyLayout(), sessionTab) } });
  act(() => closeTab("w1", sessionTab));
  expect(useOverlay.getState().overlay).toBeNull();

  // Pinned session still prompts even when confirmSessionClose is false
  const pinnedTab: Tab = { kind: "session", id: "s1", pinned: true };
  useDesk.setState({ layouts: { w1: openTab(emptyLayout(), pinnedTab) } });
  act(() => closeTab("w1", pinnedTab));
  expect(useOverlay.getState().overlay?.type).toBe("closeSession");
  expect(screen.getByText("已置顶")).toBeTruthy();

  // Programmatic skipConfirm bypasses modal
  act(() => useOverlay.setState({ overlay: null }));
  act(() => closeTab("w1", pinnedTab, { skipConfirm: true }));
  expect(useOverlay.getState().overlay).toBeNull();
});
