// @vitest-environment happy-dom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppStateSnapshot, FlowProject } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { useDesk } from "./desk";
import { ProjectEditor, ProjectGroups } from "./ProjectGroups";

const dispatch = vi.fn();
const project: FlowProject = {
  id: "both", name: "联调", revision: 10, defaultRootId: "Game",
  groups: [{ id: "default", name: "默认", bindings: [
    { rootId: "Game", worktreeId: "game" }, { rootId: "Engine", worktreeId: "engine" },
  ] }],
};
beforeEach(() => {
  const snapshot = {
    ...useFlowStore.getInitialState().snapshot, flowProjects: [project],
    projects: ["Game", "Engine"].map(id => ({ id, name: id, repoPath: "/" + id, isGitRepo: true })),
    worktrees: ["game", "engine", "dev"].map((id, i) => ({ id, projectId: i ? "Engine" : "Game",
      name: id, path: "/" + id, isMainCheckout: i < 2, branch: ["main", "master", "feat/physics"][i] })),
  } as AppStateSnapshot;
  dispatch.mockReset().mockImplementation(async cmd => {
    if (cmd.type === "worktree.catalog") return {
      trees: [{ worktreeId: "engine", branch: "master", head: "abc" }, { worktreeId: "dev" }],
      local: [{ branch: "feat/audio" }],
    };
    if (cmd.type === "files.search") return { matches: [{ path: "api.ts", line: 1, preview: cmd.worktreeId }] };
    return { project: cmd.project };
  });
  useFlowStore.setState({ snapshot, socketSnapshot: snapshot, dispatchCommand: dispatch, refreshDiff: vi.fn() });
});
afterEach(() => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
});

it("creates a project with a default group and two independent selections", async () => {
  const close = vi.fn();
  render(createElement(ProjectEditor, { close }));
  fireEvent.change(screen.getByLabelText("项目名称"), { target: { value: "联调" } });
  screen.getAllByRole("checkbox").forEach(box => fireEvent.click(box));
  fireEvent.click(screen.getByText("创建项目"));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(dispatch).toHaveBeenCalledWith({ type: "project.composition.save", project: {
    ...project, id: "", revision: 0, groups: [{ ...project.groups[0], id: "" }],
  } });
});

it("changes only the engine binding without an in-place switch or leaving the active group", async () => {
  render(createElement(ProjectGroups, { project }));
  fireEvent.click(screen.getByText("Engine"));
  fireEvent.click(screen.getByLabelText(/切换 Engine/));
  await screen.findByText("＋ feat/audio");
  fireEvent.click(screen.getByText("feat/physics"));
  await waitFor(() => expect(useFlowStore.getState().selectedWorktreeId).toBe("dev"));
  expect(useFlowStore.getState().selectedGroupId).toBe("default");
  expect(dispatch.mock.calls.map(([c]) => c.type)).toEqual(["worktree.catalog", "project.composition.save"]);
  expect(dispatch.mock.calls[1][0].project.groups[0].bindings).toEqual([
    project.groups[0].bindings[0], { rootId: "Engine", worktreeId: "dev" },
  ]);
});

it("pins a new isolated worktree to the inspected commit and retains the old binding on failure", async () => {
  render(createElement(ProjectGroups, { project }));
  fireEvent.click(screen.getByText("Engine"));
  fireEvent.click(screen.getByLabelText(/切换 Engine/));
  const input = await screen.findByPlaceholderText("工作树名称");
  fireEvent.change(input, { target: { value: "audio" } });
  dispatch.mockResolvedValueOnce({ worktree: { id: "isolated" } }).mockRejectedValueOnce(new Error("组合已变化"));
  fireEvent.click(screen.getByText("创建并切换"));
  expect((await screen.findByRole("alert")).textContent).toContain("已保留");
  expect(dispatch.mock.calls[1][0]).toEqual({
    type: "worktree.create", name: "audio", projectId: "Engine", parentHead: "abc",
    parentWorktreeId: "engine", baseRef: "master",
  });
  expect(useFlowStore.getState().selectedWorktreeId).toBe("engine");
  expect(dispatch.mock.calls[2][0].project.groups[0].bindings[1].worktreeId).toBe("isolated");
});

it("searches only the selected checkouts and opens the right same-name file", async () => {
  render(createElement(ProjectGroups, { project }));
  fireEvent.click(screen.getByLabelText("搜索组合 默认"));
  fireEvent.change(screen.getByPlaceholderText("在所有成员中搜索文本"), { target: { value: "sample" } });
  fireEvent.click(screen.getByText("搜索"));
  await waitFor(() => expect(screen.getAllByText("api.ts · 1")).toHaveLength(2));
  fireEvent.click(screen.getByText("engine"));
  expect(dispatch.mock.calls.map(([c]) => c.worktreeId)).toEqual(["game", "engine"]);
  expect(useFlowStore.getState().selectedWorktreeId).toBe("engine");
  expect(useDesk.getState().layouts.engine.groups[0].active).toBe("file:api.ts");
});
