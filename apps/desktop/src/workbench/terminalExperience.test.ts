// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AppStateSnapshot, FlowCommand, TerminalSessionRecord } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../store/useFlowStore";
import { useDesk } from "./desk";
import { emptyLayout, openTab } from "./tabs";
import { QuickCommandLauncher } from "./TerminalQuickCommands";
import { quickCommandsKey } from "./quickCommandModel";
import { TerminalResources } from "./TerminalResources";
import { LocalUsage } from "./LocalUsage";
import { StatusBar } from "./StatusBar";

const base = { title: "测试", shell: "cmd", status: "running" as const, cols: 100, rows: 30,
  createdAt: new Date(Date.now() - 67000).toISOString() };
const old = { ...base, id: "old", cwd: "/a", worktreeId: "a" };
const fresh = { ...old, id: "fresh" };
const other = { ...base, id: "other", cwd: "/b", worktreeId: "b" };
const command = { id: "build", name: "构建", text: " npm test ", appendEnter: true, projectId: "a" };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}
function setup(dispatch: (cmd: FlowCommand) => Promise<unknown>) {
  const snapshot = {
    ...useFlowStore.getState().snapshot,
    projects: ["a", "b"].map(id => ({ id, name: "项目" + id, repoPath: "/" + id })),
    worktrees: ["a", "b"].map(id => ({ id, name: "主工作区", path: "/" + id, projectId: id })),
    agentSessions: ["a", "b"].map(id => ({ id, title: "任务" + id, projectId: id, worktreeId: id, providerId: "codex" })),
    terminals: [old, other],
  } as AppStateSnapshot;
  useFlowStore.setState({ connected: true, snapshot, selectedProjectId: "a", selectedWorktreeId: "a",
    dispatchCommand: dispatch as FlowUiState["dispatchCommand"], refreshDiff: vi.fn() });
  useDesk.setState({ layouts: { a: openTab(emptyLayout(), { id: "old", kind: "terminal" }) } });
  localStorage.setItem(quickCommandsKey, JSON.stringify([command, { ...command, id: "hidden", name: "其他项目", projectId: "b" }]));
  return snapshot;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
});

function launch() {
  render(createElement(QuickCommandLauncher, { worktreeId: "a", index: 0 }));
  fireEvent.click(screen.getByLabelText("新终端快捷命令"));
  expect(screen.getByRole("dialog").textContent).toContain("/a");
  expect(screen.queryByText("其他项目")).toBeNull();
  return screen.getByText("新终端中填入");
}

it("waits for the newly created PTY and ignores saved Enter, double clicks and held Enter", async () => {
  const dispatch = vi.fn(async (cmd: FlowCommand) => {
    if (cmd.type === "terminal.create") {
      const snapshot = useFlowStore.getState().snapshot;
      useFlowStore.setState({ snapshot: { ...snapshot, terminals: [...snapshot.terminals, fresh] } });
      return { terminal: fresh };
    }
    if (cmd.type === "terminal.read") return { terminal: fresh, latestCursor: 8 };
    return { accepted: true };
  });
  setup(dispatch);
  const button = launch();
  fireEvent.keyDown(button, { key: "Enter", repeat: true });
  expect(dispatch).not.toHaveBeenCalled();
  fireEvent.keyUp(button, { key: "Enter" });
  fireEvent.click(button);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(dispatch.mock.calls.map(([c]) => c.type)).toEqual(["terminal.create", "terminal.read", "terminal.read", "terminal.prefill"]);
  expect(dispatch.mock.calls[0][0]).not.toHaveProperty("command");
  expect(dispatch.mock.calls[3][0]).toEqual({ type: "terminal.prefill", terminalId: "fresh",
    createdAt: fresh.createdAt, worktreeId: "a", projectId: "a", text: command.text });
  expect(useDesk.getState().layouts.a.groups[0].active).toBe("fresh");
});

it("invalidates a pending create even when the user switches back", async () => {
  const pending = deferred<{ terminal: TerminalSessionRecord }>();
  const dispatch = vi.fn(() => pending.promise);
  setup(dispatch);
  fireEvent.click(launch());
  await act(async () => {
    useFlowStore.setState({ selectedProjectId: "b", selectedWorktreeId: "b" });
    useFlowStore.setState({ selectedProjectId: "a", selectedWorktreeId: "a" });
    pending.resolve({ terminal: fresh });
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(useDesk.getState().layouts.a.groups[0].active).toBe("old");
});

it.each([other, old, { ...fresh, linkedAgentSessionId: "cli" }, { ...fresh, cwd: "/b" }])(
  "rejects mismatched create response %j", async terminal => {
    const dispatch = vi.fn(async () => ({ terminal }));
    setup(dispatch);
    fireEvent.click(launch());
    expect((await screen.findByRole("alert")).textContent).toMatch(/未填入/);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

it("distinguishes identical titles, shows missing metrics as unknown and returns to the right workspace", async () => {
  setup(async () => ({ terminals: [{ ...other, rssBytes: 3145728, lastActivityAt: Date.now() - 5000 }] }));
  render(createElement(TerminalResources));
  const a = screen.getByRole("menuitem", { name: /项目a.*测试/ });
  const b = screen.getByRole("menuitem", { name: /项目b.*测试/ });
  await waitFor(() => expect(b.textContent).toContain("3.0 MiB"));
  expect(a.textContent).toMatch(/运行 1 分.*内存 未知.*最后活动 未知/);
  fireEvent.click(b);
  expect(useFlowStore.getState().selectedWorktreeId).toBe("b");
  expect(useDesk.getState().layouts.b.groups[0].active).toBe("other");
});

it("discards late project responses and deduplicates sessions per day and across the range", async () => {
  const pending = deferred<unknown>();
  setup(async cmd => {
    if (cmd.type !== "usage.history" || cmd.projectId === "a") return pending.promise;
    const row = { date: cmd.to, sessionId: "b", worktreeId: "b", projectId: "b",
      turns: 2, characters: 22, durationMs: 1000, timedTurns: 2 };
    return { rows: [row, row, { ...row, date: cmd.from, durationMs: null, timedTurns: 0 }] };
  });
  render(createElement(LocalUsage, { close: vi.fn() }));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "b" } });
  await screen.findByText(/合计 1 个会话 · 4 轮 · 回复 44 字符 · 耗时 1.0 秒（仅 2 轮）/);
  await act(async () => { pending.resolve({ rows: [] }); });
  expect(screen.getAllByText("任务b")).toHaveLength(2);
  expect(screen.getByText(/费用估算未知/)).toBeTruthy();
  expect(screen.getAllByRole("heading", { level: 3 }).every(h => h.textContent?.includes("1 个会话 · 2 轮"))).toBe(true);
  fireEvent.click(screen.getByText("按会话汇总"));
  expect(screen.getAllByText("任务b")).toHaveLength(1);
  expect(screen.getByRole("button", { name: /任务b/ }).textContent).toContain("4 轮 · 回复 44 字符");
});

it("opens usage from the quota panel, filters one day and jumps to a verified session", async () => {
  const snapshot = setup(async cmd => {
    if (cmd.type !== "usage.history") return { items: [] };
    return { rows: [{ date: cmd.to, projectId: "a", worktreeId: "a", sessionId: "a",
      turns: 1, characters: 15, durationMs: 4000, timedTurns: 1 }] };
  });
  useFlowStore.setState({ snapshot: { ...snapshot, installedAgents: [{ providerId: "codex", displayName: "Codex",
    installed: true, supportsInteractiveCli: true, supportsStructuredChat: true, supportsSessionResume: true }] } });
  render(createElement(StatusBar));
  fireEvent.click(screen.getByRole("button", { name: /^Codex ·/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: "本地用量历史" }));
  const to = screen.getByLabelText("结束日期") as HTMLInputElement;
  fireEvent.change(screen.getByLabelText("开始日期"), { target: { value: to.value } });
  fireEvent.click(await screen.findByRole("button", { name: /任务a/ }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(useDesk.getState().layouts.a.groups[0].active).toBe("a");
});
