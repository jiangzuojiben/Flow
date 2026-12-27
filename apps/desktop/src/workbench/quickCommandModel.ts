import type { WsClientMessage } from "@flow/shared";
import type { FlowUiState } from "../store/useFlowStore";
import { tabName, worktreeName, type Layout } from "./tabs";

export type QuickCommand = {
  id: string;
  name: string;
  text: string;
  projectId: string | null; // Only an explicit null is global.
  appendEnter: boolean;
};

export const quickCommandsKey = "flow.terminal-commands.v1";

// PTYs interpret control bytes as keystrokes even without an appended Enter.
// Reject the entire line rather than joining or trimming a multi-line paste.
const unsafe = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;
export function commandError({ name, text }: Pick<QuickCommand, "name" | "text">) {
  if (unsafe.test(name) || unsafe.test(text)) return "请只填写单行命令，不能包含换行或控制字符。";
  if (name.length > 80 || text.length > 4096) return "名称最多 80 个字符，命令最多 4096 个字符。";
  if (!name.trim() || !text.trim()) return "请填写名称和命令。";
}

export function parseQuickCommands(raw: string | null): QuickCommand[] {
  if (raw === null) return [];
  const rows: unknown = JSON.parse(raw);
  if (!Array.isArray(rows)) throw new Error("快捷命令格式错误");
  const seen = new Set<string>();
  const commands: QuickCommand[] = [];
  for (const row of rows) {
    if (!row || typeof row.id !== "string" || !row.id || seen.has(row.id) ||
      typeof row.name !== "string" || typeof row.text !== "string" || commandError(row) ||
      !(row.projectId === null || typeof row.projectId === "string" && row.projectId.trim())) continue;
    seen.add(row.id);
    commands.push({ id: row.id, name: row.name, text: row.text, projectId: row.projectId, appendEnter: row.appendEnter === true });
  }
  return commands;
}

export function visibleInProject(command: QuickCommand, projectId: string) {
  return command.projectId === null || command.projectId === projectId;
}

type TerminalState = Pick<FlowUiState, "connected" | "selectedProjectId" | "selectedWorktreeId" | "snapshot" | "activeNav">;

export function quickCommandTarget(state: TerminalState, layout: Layout | undefined, id: string, floating: boolean) {
  const { connected, selectedProjectId, selectedWorktreeId, snapshot } = state;
  if (!connected || !layout || !selectedProjectId || !selectedWorktreeId) return;
  const terminal = snapshot.terminals.find(t => t.id === id);
  if (!terminal || terminal.status !== "running" || terminal.worktreeId !== selectedWorktreeId ||
    terminal.linkedAgentSessionId !== undefined || snapshot.agentSessions.some(s => s.activeTerminalId === id)) return;
  const wt = snapshot.worktrees.find(w => w.id === selectedWorktreeId && w.projectId === selectedProjectId);
  const project = snapshot.projects.find(p => p.id === selectedProjectId);
  if (!wt || !project) return;
  let title = "浮动终端";
  if (floating) {
    if (!layout.floating?.visible || layout.floating.id !== id) return;
  } else {
    const group = layout.groups[layout.focused];
    const tab = group?.tabs.find(t => t.id === id);
    if (state.activeNav !== "workspace" || group?.active !== id || tab?.kind !== "terminal") return;
    title = "窗格 " + (layout.focused + 1) + " · " + tabName(tab, snapshot);
  }
  return {
    id, projectId: project.id, worktreeId: wt.id, floating, projectName: project.name,
    workspace: worktreeName(wt), title, shell: terminal.shell.split(/[\\/]/).pop(),
  };
}

export type CommandTarget = NonNullable<ReturnType<typeof quickCommandTarget>>;

export function quickCommandInput(command: QuickCommand, target: CommandTarget, current: CommandTarget | undefined):
  Extract<WsClientMessage, { kind: "pty.input" }> | undefined {
  if (!current || target.id !== current.id || target.projectId !== current.projectId ||
    target.worktreeId !== current.worktreeId || target.floating !== current.floating ||
    !visibleInProject(command, current.projectId) || commandError(command)) return;
  return { kind: "pty.input", terminalId: target.id, data: command.text + (command.appendEnter === true ? "\r" : "") };
}
