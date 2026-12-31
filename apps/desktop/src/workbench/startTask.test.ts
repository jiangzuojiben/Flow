// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_AGENTS, type AppStateSnapshot, type FlowCommand, type ProjectRecord, type WorktreeRecord } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../store/useFlowStore";
import type { FlowDesktopBridge } from "../types/desktop";
import { desk, flow, selected, useOverlay } from "./actions";
import { flushDrafts, markReading, useBuffers, useDesk, useSending, type PromptDraft } from "./desk";
import { readDraftSnapshot } from "./draftCommit";
import { assignQueueRequest, draftTextLimit, queueRequest } from "./pastedText";
import { useDraftStatus } from "./promptDrafts";
import { useStartTask } from "./startTaskDraft";
import { Workspace } from "./Workspace";

const repo = { id: "repo", name: "Flow", isGitRepo: true, repoPath: "/dev/flow", defaultBranch: "main" } as ProjectRecord;
const folder = { ...repo, id: "folder", name: "Docs", isGitRepo: false, repoPath: "/docs" };
const main = { id: "main", projectId: repo.id, name: "Flow (main)", branch: "main", path: repo.repoPath,
  isMainCheckout: true, status: "ready" } as WorktreeRecord;
const docs = { ...main, id: "docs", name: "Docs (main)", projectId: folder.id, branch: "folder", baseCommit: "NONE", path: folder.repoPath };
const task = "  检查 queue.ts\n保留 @原文 与 /命令  \n";
const field = () => screen.getByRole("textbox", { name: "任务草稿" }) as HTMLTextAreaElement;
const edit = (value: string) => fireEvent.change(field(), { target: { value } });
const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const add = () => within(screen.getByRole("main")).getByText("添加项目");
const target = () => screen.getByRole("combobox", { name: "目标项目与工作区" }) as HTMLSelectElement;
const choose = (wt: WorktreeRecord) => fireEvent.change(target(), { target: { value: wt.id } });
const create = () => button("创建聊天草稿");
const prompts = () => useBuffers.getState().prompts;

function updateSnapshot(patch: Partial<AppStateSnapshot>) {
  const snapshot = { ...flow().snapshot, ...patch };
  useFlowStore.setState({ snapshot, socketSnapshot: snapshot });
}

function setup() {
  vi.stubGlobal("fetch", vi.fn(() => { throw Error("unexpected network access"); }));
  const pickDirectory = vi.fn(async (): Promise<string | null> => repo.repoPath);
  const setCloseGuardState = vi.fn();
  const listOrcaProjects = vi.fn(async () => [repo, folder].map(p => ({ name: p.name, path: p.repoPath, available: true })));
  window.flowDesktop = { pickDirectory, listOrcaProjects, setCloseGuardState, onSwitchTabEnd: () => () => {} } as unknown as FlowDesktopBridge;
  desk().configure({ onboardingDone: true, sampleCodexSuggestions: true });
  const dispatch = vi.fn(async (cmd: FlowCommand) => {
    if (cmd.type === "agents.update") return { agents: flow().snapshot.installedAgents, settings: flow().snapshot.agentSettings };
    if (cmd.type !== "project.import") throw Error(cmd.type);
    if (cmd.repoPath === "/bad") throw Error("无法打开目录");
    const [project, mainWorktree] = cmd.repoPath === repo.repoPath ? [repo, main] : [folder, docs];
    const { projects, worktrees } = flow().snapshot;
    updateSnapshot({ projects: [...projects, project], worktrees: [...worktrees, mainWorktree] });
    return { project, mainWorktree };
  });
  // Mount the real workbench, excluding only its two background reads from
  // the action log. No session, queue or provider call is expected.
  const command = async (cmd: FlowCommand) => {
    if (cmd.type === "delivery.activity") return [];
    if (cmd.type === "review.notes" && cmd.operation.action === "list") return { notes: [] };
    return dispatch(cmd);
  };
  useFlowStore.setState({ ready: true, connected: true, initialize: vi.fn(), refreshDiff: vi.fn(),
    dispatchCommand: command as FlowUiState["dispatchCommand"] });
  updateSnapshot({
    installedAgents: [{ providerId: "mock", installed: true, supportsStructuredChat: true }] as AppStateSnapshot["installedAgents"],
    agentSettings: { ...DEFAULT_AGENTS, revision: 1, preferred: "mock", permission: "plan_readonly" },
  });
  render(createElement(Workspace));
  return { pickDirectory, listOrcaProjects, setCloseGuardState, dispatch };
}

afterEach(() => {
  cleanup();
  delete window.flowDesktop;
  vi.unstubAllGlobals();
  useOverlay.setState({ overlay: null });
  useStartTask.setState(useStartTask.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
  useSending.setState(useSending.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDraftStatus.setState(useDraftStatus.getInitialState(), true);
});

it("keeps unassigned text in this window through picker cancellation, failed import and navigation", async () => {
  const { pickDirectory, dispatch, listOrcaProjects, setCloseGuardState } = setup();
  expect(screen.getByText("未选择项目")).toBeTruthy();
  expect(button("运行设置引导")).toBeTruthy();
  expect(button(/Flow Mock/)).toBeTruthy();
  edit(task);
  fireEvent.keyDown(field(), { key: "Enter" });
  fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true });
  expect(screen.queryByRole("button", { name: "发送" })).toBeNull();
  expect(setCloseGuardState).toHaveBeenLastCalledWith({ activeAiTasks: 0, hasUnsavedChanges: true });
  expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(false);
  pickDirectory.mockResolvedValueOnce(null).mockResolvedValueOnce("/bad");
  await act(async () => { fireEvent.click(add()); });
  expect(field().value).toBe(task);
  expect(readDraftSnapshot().snapshot.text).toBeNull();
  expect(dispatch).not.toHaveBeenCalled();
  fireEvent.click(add());
  await screen.findByText("无法打开目录");
  fireEvent.click(button("输入路径"));
  fireEvent.click(button("取消"));
  expect(field().value).toBe(task);
  expect(listOrcaProjects).not.toHaveBeenCalled();
  expect(dispatch.mock.calls.map(([cmd]) => cmd)).toEqual([{ type: "project.import", repoPath: "/bad" }]);
  expect(prompts()).toEqual({});
  expect(desk().layouts).toEqual({});
});

it("reviews the destination and creates one editable unsent chat using the current defaults", async () => {
  const { dispatch } = setup();
  edit(task);
  fireEvent.click(button("输入路径"));
  const dialog = within(screen.getByRole("dialog", { name: "添加本地项目" }));
  fireEvent.change(dialog.getByPlaceholderText("输入绝对路径"), { target: { value: repo.repoPath } });
  fireEvent.click(dialog.getByRole("button", { name: "添加项目" }));
  const review = await screen.findByRole("dialog", { name: "先写任务" });
  expect(target().value).toBe(main.id);
  expect(review.textContent).toContain("分支 main");
  expect(review.textContent).toContain("智能体 Flow Mock");
  expect(review.textContent).toContain("权限 只读规划");
  expect(prompts()).toEqual({});
  expect(field().value).toBe(task);
  const placeholder = selected().tab!;
  fireEvent.click(create());
  expect(selected().tab).toMatchObject({ kind: "draft", providerId: "mock", policy: "plan_readonly" });
  expect(selected().tab!.id).not.toBe(placeholder.id);
  expect(selected().group!.tabs).toHaveLength(1);
  expect(prompts()).toEqual({ [selected().tab!.id]: { text: task, attachments: [] } });
  const chat = screen.getByLabelText("聊天输入框") as HTMLTextAreaElement;
  expect(chat.value).toBe(task);
  expect(document.activeElement).toBe(chat);
  fireEvent.change(chat, { target: { value: "继续编辑" } });
  expect(prompts()[selected().tab!.id].text).toBe("继续编辑");
  expect(useStartTask.getState().text).toBe("");
  expect(dispatch.mock.calls.map(([cmd]) => cmd.type)).toEqual(["project.import"]);
  expect(fetch).not.toHaveBeenCalled();
});

it("retains edits while the picker is pending and waits for .flow review even if the workspace arrives first", async () => {
  const { pickDirectory, dispatch } = setup();
  let pick!: (path: string) => void;
  let finish!: () => void;
  pickDirectory.mockImplementationOnce(() => new Promise(resolve => { pick = resolve; }));
  dispatch.mockImplementationOnce(async () => {
    updateSnapshot({ projects: [repo], worktrees: [main] });
    flow().selectWorktree(main.id);
    await new Promise<void>(resolve => { finish = resolve; });
    return { project: repo, mainWorktree: main, preview: { scanId: "scan", projectId: repo.id,
      files: [], skipped: ["unavailable"], truncated: false } };
  });
  edit("第一版");
  fireEvent.click(add());
  edit(task);
  await act(async () => { pick(repo.repoPath); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(prompts()).toEqual({});
  await act(async () => { finish(); });
  expect(screen.getByRole("dialog", { name: "导入 .flow 项目配置" })).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "先写任务" })).toBeNull();
  fireEvent.click(button("取消导入"));
  expect(field().value).toBe(task);
  expect(prompts()).toEqual({});
  fireEvent.click(create());
  const id = selected().tab!.id;
  expect(prompts()[id].text).toBe(task);
  await act(async () => { flushDrafts(); });
  const { snapshot } = readDraftSnapshot();
  expect(snapshot.owners).toEqual({ [id]: { kind: "draft", worktreeId: main.id } });
  expect(JSON.parse(snapshot.text!)).toEqual({ [id]: task });
  expect(dispatch.mock.calls.map(([cmd]) => cmd.type)).toEqual(["project.import"]);
});

it("waits for Orca multi-import, allows cancellation and does not bind to the last imported checkout", async () => {
  const { dispatch } = setup();
  edit(task);
  fireEvent.click(button("从 Orca 添加项目"));
  fireEvent.click(await screen.findByRole("button", { name: "全选" }));
  fireEvent.click(button(/添加所选项目/));
  await screen.findByRole("dialog", { name: "先写任务" });
  expect(flow().selectedWorktreeId).toBe(docs.id);
  expect(target().value).toBe("");
  expect(create().disabled).toBe(true);
  choose(docs);
  expect(screen.getByText("普通文件夹 · 无分支")).toBeTruthy();
  edit(task + "再检查一次");
  fireEvent.click(button("取消"));
  expect(prompts()).toEqual({});
  fireEvent.click(button(/继续填写任务/));
  expect(field().value).toBe(task + "再检查一次");
  choose(main);
  expect(flow().selectedWorktreeId).toBe(docs.id);
  fireEvent.click(create());
  expect(flow().selectedWorktreeId).toBe(main.id);
  expect(prompts()).toEqual({ [selected().tab!.id]: { text: task + "再检查一次", attachments: [] } });
  expect(dispatch.mock.calls.map(([cmd]) => cmd)).toEqual([
    { type: "project.import", name: repo.name, repoPath: repo.repoPath },
    { type: "project.import", name: folder.name, repoPath: folder.repoPath },
  ]);
});

it("keeps typing through a second directory choice and Escape without assigning text to the wrong project", async () => {
  const { pickDirectory, dispatch } = setup();
  edit(task);
  fireEvent.click(add());
  const review = await screen.findByRole("dialog", { name: "先写任务" });
  let finish!: (path: string) => void;
  pickDirectory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(within(review).getByRole("button", { name: "添加项目" }));
  expect(target().disabled).toBe(true);
  expect(create().disabled).toBe(true);
  edit(task + "改到 Docs");
  await act(async () => { finish(folder.repoPath); });
  expect(target().disabled).toBe(false);
  expect(target().value).toBe("");
  fireEvent(review, new Event("cancel", { cancelable: true }));
  expect(prompts()).toEqual({});
  fireEvent.click(button(/继续填写任务/));
  expect(field().value).toBe(task + "改到 Docs");
  choose(docs);
  fireEvent.click(create());
  expect(selected().wt?.id).toBe(docs.id);
  expect(prompts()).toEqual({ [selected().tab!.id]: { text: task + "改到 Docs", attachments: [] } });
  expect(dispatch.mock.calls.map(([cmd]) => cmd.type)).toEqual(["project.import", "project.import"]);
});

it("keeps the onboarding Mock example separate from the unassigned task", async () => {
  const { dispatch } = setup();
  edit(task);
  fireEvent.click(button("离线体验 · Flow Mock"));
  const wizard = within(await screen.findByRole("dialog", { name: "Flow 首次引导" }));
  fireEvent.change(wizard.getByLabelText("离线示例任务"), { target: { value: "只读示例" } });
  fireEvent.click(wizard.getByRole("button", { name: "试用 Flow Mock" }));
  fireEvent.click(await wizard.findByRole("button", { name: "选择本地文件夹" }));
  await screen.findByRole("dialog", { name: "先写任务" });
  expect(field().value).toBe(task);
  const example = selected().tab!;
  expect(example).toMatchObject({ kind: "draft", providerId: "mock", policy: "plan_readonly" });
  expect(prompts()).toEqual({ [example.id]: { text: "只读示例", attachments: [] } });
  fireEvent.click(create());
  expect(prompts()[example.id].text).toBe("只读示例");
  expect(prompts()[selected().tab!.id].text).toBe(task);
  expect(dispatch.mock.calls.map(([cmd]) => cmd.type)).toEqual(["agents.update", "project.import"]);
});

it("keeps both projects' other drafts, permissions, references and queue receipts private", () => {
  const { dispatch } = setup();
  const originals = [main, docs].map(wt => {
    const prompt: PromptDraft = {
      text: "已有草稿 " + wt.id,
      attachments: [{ name: "a.txt", text: wt.id + "/a.txt", delivery: "workspace_ref" }],
      quotes: [{ messageId: "message-" + wt.id, text: "原话 " + wt.id, author: "user" }],
      reviewRefs: [{ wtId: wt.id, id: "review", revision: 1 }],
    };
    return { wt, prompt, receipt: assignQueueRequest(prompt) };
  });
  act(() => {
    updateSnapshot({ projects: [repo, folder], worktrees: [main, docs] });
    for (const { wt, prompt } of originals) {
      desk().open(wt.id, { id: "old-" + wt.id, kind: "draft", providerId: "codex", policy: "full-access", confirmFullAccess: true });
      useBuffers.getState().setPrompt("old-" + wt.id, prompt);
    }
    flow().selectWorktree(main.id);
  });
  fireEvent.click(button("新标签页"));
  fireEvent.click(screen.getByRole("menuitem", { name: "先写任务" }));
  expect(document.activeElement).toBe(field());
  expect(field().value).toBe("");
  edit(task);
  choose(main);
  choose(docs);
  expect(field().value).toBe(task);
  fireEvent.click(create());
  expect(selected().wt?.id).toBe(docs.id);
  expect(selected().group!.tabs.map(t => t.id)).toEqual(["old-docs", selected().tab!.id]);
  expect(selected().tab).toMatchObject({ kind: "draft", providerId: "mock", policy: "plan_readonly" });
  expect(selected().tab).not.toHaveProperty("confirmFullAccess");
  const next = prompts()[selected().tab!.id];
  expect(next).toEqual({ text: task, attachments: [] });
  expect(queueRequest(next)).toBeUndefined();
  for (const { wt, prompt, receipt } of originals) {
    expect(prompts()["old-" + wt.id]).toBe(prompt);
    expect(queueRequest(prompts()["old-" + wt.id])).toBe(receipt);
    expect(desk().layouts[wt.id].groups[0].tabs[0]).toMatchObject({ policy: "full-access", confirmFullAccess: true });
  }
  expect(dispatch).not.toHaveBeenCalled();
});

it("retains text after a failed draft allocation, preserves in-flight attachments and respects saving opt-out", async () => {
  const { dispatch } = setup();
  act(() => {
    desk().configure({ rememberDrafts: false });
    updateSnapshot({
      installedAgents: [{ providerId: "codex", installed: true, supportsStructuredChat: true }] as AppStateSnapshot["installedAgents"],
      agentSettings: { ...DEFAULT_AGENTS, revision: 2, preferred: "codex", permission: "ask" },
    });
  });
  edit(task);
  fireEvent.click(add());
  await screen.findByRole("dialog", { name: "先写任务" });
  const placeholder = selected().tab!;
  const make = desk().createDraft;
  act(() => {
    markReading(placeholder.id, true);
    useDesk.setState({ createDraft: (...args) => ({ ...make(...args), id: placeholder.id }) });
  });
  fireEvent.click(create());
  expect(screen.getByRole("alert").textContent).toContain("草稿已存在");
  expect(prompts()).toEqual({});
  expect(field().value).toBe(task);
  act(() => useDesk.setState({ createDraft: make }));
  fireEvent.click(create());
  expect(selected().tab).toMatchObject({ kind: "draft", providerId: "codex", policy: "ask" });
  expect(selected().group!.tabs.map(t => t.id)).toEqual([placeholder.id, selected().tab!.id]);
  expect(prompts()).toEqual({ [selected().tab!.id]: { text: task, attachments: [] } });
  await act(async () => { flushDrafts(); });
  expect(readDraftSnapshot().snapshot.text).toBeNull();
  expect(dispatch.mock.calls.map(([cmd]) => cmd.type)).toEqual(["project.import"]);
});

it("requires a fresh choice after a branch changes and blocks invalid targets and recovery conflicts", async () => {
  const { dispatch } = setup();
  edit(task);
  fireEvent.click(add());
  await screen.findByRole("dialog", { name: "先写任务" });
  const newer = { ...main, branch: "next" };
  act(() => updateSnapshot({ worktrees: [newer, { ...docs, status: "archived" }, { ...docs, id: "orphan" }] }));
  expect(target().options).toHaveLength(2);
  expect(target().value).toBe("");
  expect(create().disabled).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("目标已变化");
  choose(newer);
  expect(screen.getByText("分支 next")).toBeTruthy();
  act(() => useDraftStatus.setState({ readError: true }));
  expect(create().disabled).toBe(true);
  expect(field().value).toBe(task);
  act(() => useDraftStatus.setState({ readError: false }));
  expect(create().disabled).toBe(false);
  act(() => useFlowStore.setState({ socketSnapshot: undefined }));
  expect(create().disabled).toBe(true);
  act(() => {
    updateSnapshot({ projects: [folder], worktrees: [docs] });
    flow().selectWorktree(docs.id);
  });
  expect(target().value).toBe("");
  expect(create().disabled).toBe(true);
  act(() => updateSnapshot({ projects: [], worktrees: [] }));
  expect(field().value).toBe(task);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(prompts()).toEqual({});
  expect(dispatch.mock.calls.map(([cmd]) => cmd.type)).toEqual(["project.import"]);
});

it("leaves blank imports alone, rejects files and preserves oversized text for editing", async () => {
  const { dispatch } = setup();
  fireEvent.click(add());
  await screen.findByLabelText("聊天输入框");
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(button("新标签页"));
  fireEvent.click(screen.getByRole("menuitem", { name: "先写任务" }));
  expect(create().disabled).toBe(true);
  edit("  \n ");
  expect(create().disabled).toBe(true);
  edit(task);
  const files = [new File(["content"], "file.txt")];
  expect(fireEvent.paste(field(), { clipboardData: { files } })).toBe(false);
  expect(fireEvent.drop(field(), { dataTransfer: { files, types: ["Files"] } })).toBe(false);
  expect(field().value).toBe(task);
  edit("字".repeat(draftTextLimit + 1));
  expect(create().disabled).toBe(true);
  expect(field().value.length).toBe(draftTextLimit + 1);
  edit(task);
  expect(create().disabled).toBe(false);
  expect(prompts()).toEqual({});
  expect(dispatch.mock.calls.map(([cmd]) => cmd.type)).toEqual(["project.import"]);
});
