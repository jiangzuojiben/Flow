// @vitest-environment happy-dom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createOpenCvGraph, type AppStateSnapshot, type FlowCommand } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../../../store/useFlowStore";
import { invalidateFiles } from "../../../workbench/fileCache";
import { OpenCvTemplate } from "./OpenCvTemplate";
import { visualRule } from "./presentation";

afterEach(() => {
  cleanup();
  invalidateFiles();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
});

it("finds images beyond the first page, filters non-images and still accepts an unindexed path", async () => {
  const candidate = "screenshots/最后一张.WebP";
  const dispatch = vi.fn(async (cmd: FlowCommand) => {
    if (cmd.type === "files.list") return { paths: ["first.png"], directories: [], truncated: true };
    if (cmd.type === "files.find" && cmd.worktreeId === "wt" && cmd.query === "最后")
      return { paths: ["最后.md", candidate, candidate], truncated: false };
    throw new Error("Unexpected command " + cmd.type);
  });
  const snapshot = { ...useFlowStore.getInitialState().snapshot,
    worktrees: [{ id: "wt", name: "app", projectId: "p", path: "/app", branch: "main" }],
  } as AppStateSnapshot;
  useFlowStore.setState({ snapshot, dispatchCommand: dispatch as unknown as FlowUiState["dispatchCommand"] });
  const create = vi.fn(async () => {});
  const close = vi.fn();
  render(createElement(OpenCvTemplate, { worktreeId: "wt", create, close }));
  expect(dispatch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("工作区截图"));
  const path = screen.getByLabelText("候选截图");
  fireEvent.change(path, { target: { value: "最后" } });
  expect((await screen.findAllByRole("option")).map(e => e.textContent)).toEqual([candidate]);
  fireEvent.keyDown(path, { key: "ArrowDown" });
  fireEvent.keyDown(path, { key: "Enter" });
  expect(screen.queryByRole("option")).toBeNull();
  fireEvent.change(screen.getByLabelText("基准截图"), { target: { value: ".\\hidden\\base.png" } });
  fireEvent.click(screen.getByLabelText("报告后追加人工复核"));
  fireEvent.click(screen.getByText("创建节点图"));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(create).toHaveBeenCalledWith(createOpenCvGraph({
    paths: { baseline: "hidden/base.png", candidate }, manualReview: true,
  }), "OpenCV 自动验收");
});

it("shows the effective defaults, ignored regions and both active thresholds before execution", () => {
  const [, , measure, check] = createOpenCvGraph().nodes;
  expect(visualRule({ ...measure, params: {} })).toBe("通道容差 12 · 原始尺寸");
  expect(visualRule({ ...check, params: {} })).toBe("占比 ≤ 0.1%");
  expect(visualRule({ ...measure, params: { tolerance: 0, ignoreRegions: "0,0,1,2\r\n\n1,1,1,1" } }))
    .toBe("通道容差 0 · 忽略 2 个区域");
  expect(visualRule({ ...check, params: { maxChangedPercent: 0, maxChangedPixels: 5 } }))
    .toBe("占比 ≤ 0% · ≤ 5 px");
});
