// @vitest-environment happy-dom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { EpicDeliveryState } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { useDesk } from "../../workbench/desk";
import { EpicLandDialog } from "./EpicLandDialog";

afterEach(() => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
});

it("opens a conflict chat in the epic checkout and sends the pinned base and literal paths without landing", async () => {
  const dates = { createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  const epic = { ...dates, id: "E-03", projectId: "project", title: "交付", summary: "test", createdBy: "local" };
  const delivery: EpicDeliveryState = {
    projectId: epic.projectId, epicId: epic.id, status: "conflict", conflictFiles: ["交付 [1].txt"],
    policy: { autoLand: true, mode: "merge", cleanupWorktree: true },
    worktreeId: "isolated", branch: "flow/epic", baseBranch: "main", baseCommit: "abc12345",
  };
  const dispatchCommand = vi.fn().mockResolvedValueOnce({ session: { id: "resolution" } }).mockResolvedValueOnce({});
  useFlowStore.setState({
    activeNav: "teamwork", selectedWorktreeId: "main", dispatchCommand, refreshDiff: vi.fn(),
    snapshot: {
      ...useFlowStore.getState().snapshot,
      worktrees: [{ ...dates, id: "isolated", projectId: epic.projectId, name: "epic", path: "/isolated",
        branch: "flow/epic", baseRef: "main", baseCommit: "original", isMainCheckout: false, status: "ready" }],
      installedAgents: [{ providerId: "codex", displayName: "Codex", installed: true,
        supportsStructuredChat: true, supportsInteractiveCli: true, supportsSessionResume: true }],
    },
  });
  const close = vi.fn();
  render(createElement(EpicLandDialog, {
    epic, delivery, siblings: [], action: "合入主分支", status: "存在冲突", pr: false, checking: false,
    error: "", canSubmit: false, refresh: vi.fn(), close, onResult: vi.fn(),
  }));
  expect(screen.getByRole("button", { name: "确认合入" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /让智能体解冲突/ }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(dispatchCommand.mock.calls).toEqual([
    [expect.objectContaining({ type: "session.create", worktreeId: "isolated", surface: "chat", providerId: "codex" })],
    [{ type: "session.send", sessionId: "resolution", prompt: expect.stringContaining("abc12345") }],
  ]);
  expect(dispatchCommand.mock.calls[1][0].prompt).toContain(delivery.conflictFiles[0]);
  expect(useFlowStore.getState()).toMatchObject({ selectedWorktreeId: "isolated", activeNav: "workspace" });
  expect(useDesk.getState().layouts.isolated.groups[0].tabs).toContainEqual({ kind: "session", id: "resolution" });
});
