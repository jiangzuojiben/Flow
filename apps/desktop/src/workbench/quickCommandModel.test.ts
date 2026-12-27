import { describe, expect, test } from "vitest";
import type { AppStateSnapshot } from "@flow/shared";
import {
  commandError, parseQuickCommands, quickCommandInput, quickCommandTarget, visibleInProject, type QuickCommand,
} from "./quickCommandModel";
import { emptyLayout, openTab, splitTab } from "./tabs";

const command: QuickCommand = { id: "build", name: "构建", projectId: "one", text: " npm run build ", appendEnter: false };
const globalCommand = { ...command, id: "test", text: "npm test", projectId: null, appendEnter: true };
const terminal = { id: "a", title: "终端", worktreeId: "main", status: "running", shell: "pwsh.exe" };
const snapshot = {
  projects: [{ id: "one", name: "同名项目" }, { id: "two", name: "同名项目" }],
  worktrees: [{ id: "main", projectId: "one", name: "主工作区" }, { id: "child", projectId: "one", name: "分支" }],
  terminals: [terminal, { ...terminal, id: "b" }, { ...terminal, id: "c", worktreeId: "child" }],
  agentSessions: [{ id: "agent", activeTerminalId: "agent-pty" }],
} as unknown as AppStateSnapshot;
const state = {
  connected: true, activeNav: "workspace" as const, selectedProjectId: "one", selectedWorktreeId: "main", snapshot,
};
const layout = openTab(emptyLayout(), { id: "a", kind: "terminal", title: "构建窗口" });
const target = quickCommandTarget(state, layout, "a", false)!;

describe("terminal quick commands", () => {
  test("isolates project commands by ID and shares them with worktrees of the same project", () => {
    const commands = parseQuickCommands(JSON.stringify([command, globalCommand]));
    expect(commands.filter(c => visibleInProject(c, "one"))).toEqual([command, globalCommand]);
    expect(commands.filter(c => visibleInProject(c, "two"))).toEqual([globalCommand]);
    const child = quickCommandTarget({ ...state, selectedWorktreeId: "child" },
      openTab(emptyLayout(), { id: "c", kind: "terminal" }), "c", false)!;
    expect(quickCommandInput(command, child, child)?.terminalId).toBe("c");
    expect(quickCommandInput({ ...command, projectId: "two" }, target, target)).toBeUndefined();
  });

  test("requires explicit global scope and literal true to execute, even in persisted records", () => {
    expect(parseQuickCommands(null)).toEqual([]);
    expect(() => parseQuickCommands("not json")).toThrow();
    expect(() => parseQuickCommands("{}")).toThrow();
    const stored = parseQuickCommands(JSON.stringify([
      null, {}, { ...command, projectId: undefined }, { ...command, projectId: "" }, { ...command, projectId: 1 },
      { ...command, text: 1 }, { ...command, appendEnter: undefined }, { ...command, appendEnter: true },
      { ...globalCommand, appendEnter: "true" },
    ]));
    expect(stored).toEqual([command, { ...globalCommand, appendEnter: false }]);
  });

  test("preserves spaces verbatim and adds exactly one Enter in the same frame only on request", () => {
    expect(quickCommandInput(command, target, target)).toEqual({
      kind: "pty.input", terminalId: "a", data: " npm run build ",
    });
    expect(quickCommandInput(globalCommand, target, target)).toEqual({
      kind: "pty.input", terminalId: "a", data: "npm test\r",
    });
    expect(commandError({ ...command, text: "echo 你好" })).toBeUndefined();
    expect(commandError({ ...command, text: "   " })).toBeTruthy();
    expect(commandError({ ...command, name: " " })).toBeTruthy();
    expect(commandError({ ...command, text: "x".repeat(4097) })).toBeTruthy();
  });

  test("rejects control bytes, pasted line breaks and direction overrides at load and dispatch", () => {
    const controls = Array.from({ length: 32 }, (_, i) => String.fromCharCode(i));
    for (const char of [...controls, "\r\n", "\x7f", "\x85", "\x9b", "\u2028", "\u2029", "\u202e"]) {
      const bad = { ...command, text: "echo ok" + char + "exit" };
      expect(commandError(bad)).toBeTruthy();
      expect(parseQuickCommands(JSON.stringify([bad]))).toEqual([]);
      expect(quickCommandInput(bad, target, target)).toBeUndefined();
      expect(quickCommandInput({ ...bad, appendEnter: true }, target, target)).toBeUndefined();
    }
  });

  test("identifies the focused tab or visible floating terminal and never falls back to another pane", () => {
    expect(target.title).toBe("窗格 1 · 构建窗口");
    const split = splitTab(layout, { id: "b", kind: "terminal" }, "right");
    expect(quickCommandTarget(state, split, "a", false)).toBeUndefined();
    const right = quickCommandTarget(state, split, "b", false)!;
    expect(right.title).toBe("窗格 2 · 终端");
    expect(quickCommandInput(globalCommand, target, right)).toBeUndefined();
    const floating = { ...layout, floating: { id: "b", visible: true } };
    expect(quickCommandTarget(state, floating, "a", true)).toBeUndefined();
    const panel = quickCommandTarget(state, floating, "b", true)!;
    expect(quickCommandInput(command, panel, panel)?.terminalId).toBe("b");
    expect(quickCommandInput(command, panel, right)).toBeUndefined();
    expect(quickCommandTarget(state, { ...layout, floating: { id: "b", visible: false } }, "b", true)).toBeUndefined();
  });

  test("refuses stale project, workspace, disconnected, closed, exited and agent targets", () => {
    const resolve = (changes: Partial<typeof state>) => quickCommandTarget({ ...state, ...changes }, layout, "a", false);
    for (const current of [
      resolve({ connected: false }), resolve({ selectedProjectId: "two" }), resolve({ selectedWorktreeId: "child" }),
      resolve({ snapshot: { ...snapshot, terminals: [] } }),
      resolve({ snapshot: { ...snapshot, terminals: [{ ...snapshot.terminals[0], status: "exited" }] } }),
      resolve({ snapshot: { ...snapshot, terminals: [{ ...snapshot.terminals[0], linkedAgentSessionId: "agent" }] } }),
      resolve({ snapshot: { ...snapshot, agentSessions: [{ ...snapshot.agentSessions[0], activeTerminalId: "a" }] } }),
    ]) {
      expect(current).toBeUndefined();
      expect(quickCommandInput(command, target, current)).toBeUndefined();
    }
    expect(quickCommandInput(globalCommand, target, { ...target, projectId: "two" })).toBeUndefined();
    expect(quickCommandInput(globalCommand, target, { ...target, worktreeId: "child" })).toBeUndefined();
  });
});
