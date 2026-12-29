// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_AGENTS, type AppStateSnapshot, type FlowCommand, type ProjectRecord, type WorktreeRecord } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../store/useFlowStore";
import type { FlowDesktopBridge } from "../types/desktop";
import { WorktreeForm } from "./Dialogs";
import { useBuffers, useDesk } from "./desk";
import { createWorktree, useOverlay } from "./actions";
import { worktreeSource } from "./worktreeSource";
import { EditorDialog, ProjectSetupDialog } from "./ProjectTools";
import { OnboardingWizard } from "./onboarding/OnboardingWizard";

const a = { id: "a", isGitRepo: true, repoPath: "/project A", defaultBranch: "main", name: "A" } as ProjectRecord;
const b = { ...a, id: "b", name: "B", repoPath: "/project B", defaultBranch: "next" };
const agents = [{ providerId: "mock", installed: true, supportsStructuredChat: true }] as AppStateSnapshot["installedAgents"];
const snapshot = { ...useFlowStore.getInitialState().snapshot, projects: [a, b], installedAgents: agents,
  agentSettings: DEFAULT_AGENTS,
  teamTickets: [{ projectId: a.id, id: "T-001", title: "A title", branch: "fix" },
    { projectId: b.id, id: "T-001", title: "B title" }] as AppStateSnapshot["teamTickets"] };

const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const input = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
function setup() {
  let id = 0;
  const dispatch = vi.fn(async (cmd: FlowCommand) => {
    if (cmd.type === "worktree.create") return { worktree: { ...cmd, id: "tree" + ++id } };
    if (cmd.type === "agents.update") return { agents, settings: { ...DEFAULT_AGENTS, preferred: "mock", revision: 1 } };
    if (cmd.type === "project.import") return { mainWorktree: { id: "import", projectId: "a" } };
    throw Error(cmd.type);
  });
  useFlowStore.setState({ snapshot, connected: true, selectedProjectId: a.id,
    dispatchCommand: dispatch as FlowUiState["dispatchCommand"], refreshDiff: vi.fn(),
    fetchBranches: async () => ["main", "fix"] });
  return dispatch;
}

afterEach(() => {
  cleanup();
  delete window.flowDesktop;
  useOverlay.setState({ overlay: null });
  useDesk.setState(useDesk.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
  useFlowStore.setState(useFlowStore.getInitialState(), true);
});

it("only offers projects globally and ignores stale branches, even if a parent branch name matches", async () => {
  const dispatch = setup();
  createWorktree(a);
  expect(useOverlay.getState().overlay).toMatchObject({ global: false });
  createWorktree();
  expect(useOverlay.getState().overlay).toMatchObject({ global: true });
  let old!: (branches: string[]) => void;
  useFlowStore.setState({ fetchBranches: async id => id === a.id ? new Promise<string[]>(resolve => { old = resolve; }) : ["next"] });
  render(createElement(WorktreeForm, { project: a, global: true,
    parent: { id: "p", branch: "next", projectId: a.id } as WorktreeRecord, parentHead: "abc" }));
  change("名称", "my task");
  change("备注", "keep");
  change("目标项目", b.id);
  await screen.findByText("next");
  await act(async () => old(["old"]));
  expect(input("基于分支").value).toBe("next");
  click("创建工作区");
  await waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  expect(dispatch.mock.calls[0][0]).toMatchObject({ projectId: "b", name: "my task", comment: "keep",
    baseRef: "next", parentWorktreeId: undefined, parentHead: undefined });
});

it("creates editable, separate unsent drafts and clears fields when continuing", async () => {
  const dispatch = setup();
  render(createElement(WorktreeForm, { project: a }));
  expect(screen.queryByLabelText("目标项目")).toBeNull();
  await screen.findByText("main");
  change("名称", "#T-001");
  click("使用预填");
  expect(input("名称").value).toBe("A title");
  expect(input("基于分支").value).toBe("fix");
  change("名称", "edited");
  change("备注", "first note");
  change("首条任务", "mock");
  expect(input("任务草稿").value).toBe("first note");
  change("任务草稿", "only first");
  fireEvent.click(input("创建后继续新建"));
  click("创建工作区");
  await screen.findByText(/已创建 edited/);
  expect(input("备注").value).toBe("");
  expect(input("基于分支").value).toBe("main");
  expect(input("首条任务").value).toBe("");
  expect(input("名称").value).toBe("");
  expect(dispatch.mock.calls[0][0]).toMatchObject({ name: "edited", comment: "first note\n来源 · Flow 工单 T-001" });
  change("名称", "second");
  change("首条任务", "mock");
  expect(input("任务草稿").value).toBe("");
  change("任务草稿", "only second");
  click("创建工作区");
  await screen.findByText(/已创建 second/);
  const drafts = ["tree1", "tree2"].map(id => useDesk.getState().layouts[id].groups[0].tabs[0]);
  expect(drafts.map(d => useBuffers.getState().prompts[d.id].text)).toEqual(["only first", "only second"]);
  expect(dispatch.mock.calls.map(([cmd]) => cmd.type)).toEqual(["worktree.create", "worktree.create"]);
});

it("resolves local sources by project and previews links without credentials or lookups", () => {
  expect(worktreeSource("t-001", "b", snapshot, [])?.title).toBe("B title");
  expect(worktreeSource("#T-001", "other", snapshot, [])).toBeUndefined();
  expect(worktreeSource("feature/foo", "a", snapshot, ["feature/foo"])).toMatchObject({ branch: "feature/foo", title: "foo" });
  expect(worktreeSource("https://user:pass@example.test/issues/7?token=secret#f", "a", snapshot, []))
    .toEqual({ remote: true, source: "https://example.test/issues/7", title: "issues-7" });
  expect(worktreeSource("ordinary name", "a", snapshot, [])).toBeUndefined();
});

it("never registers a late clone after cancellation", async () => {
  const dispatch = setup();
  let finish!: (path: string) => void;
  const cancelSetup = vi.fn(async () => {});
  const setupProject = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
  window.flowDesktop = { setupProject, cancelSetup } as unknown as FlowDesktopBridge;
  render(createElement(ProjectSetupDialog));
  change("创建方式", "clone");
  change("仓库来源", "/test/source");
  change("父目录", "/test");
  change("新目录名", "copy");
  expect(setupProject).not.toHaveBeenCalled();
  click("确认克隆并添加");
  click("取消");
  expect(cancelSetup).toHaveBeenCalledOnce();
  await act(async () => finish("/test/copy"));
  expect(dispatch).not.toHaveBeenCalled();
});

it("uses the exact editor target, with explicit choice and a fallback after failure", async () => {
  const openEditor = vi.fn(async () => { throw Error("未安装"); });
  const openInExplorer = vi.fn(async () => {});
  window.flowDesktop = { openEditor, openInExplorer } as unknown as FlowDesktopBridge;
  const target = { projectId: "a", worktreeId: "child", path: "/a folder/child" };
  render(createElement(EditorDialog, { target }));
  expect(openEditor).not.toHaveBeenCalled();
  change("本机编辑器", "cursor");
  click("打开");
  await screen.findByText("未安装");
  expect(openEditor).toHaveBeenCalledWith(target, "cursor");
  click("系统文件管理器");
  await waitFor(() => expect(openInExplorer).toHaveBeenCalledWith(target.path));
});

it("opens an offline example in two actions without agent discovery or sending", async () => {
  const dispatch = setup();
  useFlowStore.setState({ snapshot: { ...snapshot, projects: [] } });
  window.flowDesktop = { pickDirectory: async () => "/test/project" } as FlowDesktopBridge;
  render(createElement(OnboardingWizard));
  change("离线示例任务", "read only");
  click("试用 Flow Mock");
  await screen.findByText("选择本地文件夹");
  click("选择本地文件夹");
  await waitFor(() => expect(useDesk.getState().prefs.onboardingDone).toBe(true));
  const tab = useDesk.getState().layouts.import.groups[0].tabs[0];
  expect(tab).toMatchObject({ kind: "draft", providerId: "mock", policy: "plan_readonly" });
  expect(useBuffers.getState().prompts[tab.id].text).toBe("read only");
  expect(dispatch.mock.calls.map(([cmd]) => cmd.type)).toEqual(["agents.update", "project.import"]);
});

it("keeps a branch lookup failure recoverable and never requires a ticket", async () => {
  const dispatch = setup();
  useFlowStore.setState({ fetchBranches: async () => { throw Error("offline"); } });
  render(createElement(WorktreeForm, { project: a }));
  await screen.findByLabelText("基于分支");
  change("名称", "T-unknown");
  click("创建工作区");
  await waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  expect(dispatch.mock.calls[0][0]).toMatchObject({ name: "T-unknown", baseRef: "main", comment: "" });
  expect(useBuffers.getState().prompts).toEqual({});
});

it("only imports the successfully prepared path and ignores unrelated progress", async () => {
  const dispatch = setup();
  let finish!: (path: string) => void;
  let progress!: (id: string, status: string) => void;
  let job = "";
  window.flowDesktop = {
    setupProject: (request: { id: string }) => {
      job = request.id;
      return new Promise<string>(resolve => { finish = resolve; });
    },
    onSetupProgress: (update: typeof progress) => { progress = update; return () => {}; },
  } as unknown as FlowDesktopBridge;
  render(createElement(ProjectSetupDialog));
  change("创建方式", "git");
  change("父目录", "/test");
  change("新目录名", "new");
  click("确认创建并添加");
  act(() => { progress(job, "初始化中"); progress("other", "无关操作"); });
  expect(screen.getByText("初始化中")).toBeTruthy();
  expect(dispatch).not.toHaveBeenCalled();
  await act(async () => finish("/resolved/new"));
  expect(dispatch).toHaveBeenCalledWith({ type: "project.import", repoPath: "/resolved/new" });
});

it("preserves skip and the full settings replay with a way back to quick start", async () => {
  setup();
  useFlowStore.setState({ connected: false });
  const view = render(createElement(OnboardingWizard));
  click("跳过引导");
  expect(useDesk.getState().prefs.onboardingDone).toBe(true);
  view.unmount();
  render(createElement(OnboardingWizard, { replay: true }));
  expect(screen.getByText("本机运行环境检查")).toBeTruthy();
  click("快速开始");
  expect(screen.getByText("试用 Flow Mock")).toBeTruthy();
});

it.each([["聊天", "chat"], ["终端", "cli"]])("stores the %s choice without launching a session", async (label, surface) => {
  const dispatch = setup();
  render(createElement(OnboardingWizard));
  fireEvent.click(screen.getByText(label));
  await screen.findByText("添加你的第一个项目");
  expect(dispatch).toHaveBeenCalledOnce();
  expect(dispatch.mock.calls[0][0]).toMatchObject({ type: "agents.update", change: { patch: { surface } } });
});
