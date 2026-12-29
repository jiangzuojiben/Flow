import type { TerminalSessionRecord } from "@flow/shared";
import { createOrdinaryTerminal, desk, flow } from "./actions";
import { commandError, visibleInProject, type QuickCommand } from "./quickCommandModel";
import { worktreeName } from "./tabs";

export function commandWorkspace(worktreeId: string, index: number) {
  const { connected, serverUrl, selectedProjectId, selectedWorktreeId, snapshot, activeNav } = flow();
  const layout = desk().layouts[worktreeId];
  const group = layout?.groups[index];
  const wt = snapshot.worktrees.find(w => w.id === worktreeId && w.projectId === selectedProjectId);
  const project = snapshot.projects.find(p => p.id === selectedProjectId);
  if (!connected || selectedWorktreeId !== worktreeId || !wt || !project || !group || layout.focused !== index) return;
  return {
    serverUrl, activeNav, worktreeId, projectId: project.id, projectName: project.name, workspace: worktreeName(wt),
    index, paneId: group.paneId, active: group.active, path: wt.path, branch: wt.branch,
    floatingId: layout.floating?.visible ? layout.floating.id : undefined,
  };
}

export type CommandWorkspace = NonNullable<ReturnType<typeof commandWorkspace>>;

export function stillSelected(origin: CommandWorkspace) {
  const current = commandWorkspace(origin.worktreeId, origin.index);
  return current && (Object.keys(origin) as (keyof CommandWorkspace)[]).every(key => current[key] === origin[key]);
}

export async function fillNewTerminal(origin: CommandWorkspace, command: QuickCommand, signal: AbortSignal,
  unchanged: () => boolean) {
  const { worktreeId, projectId } = origin;
  const check = () => {
    if (signal.aborted || !stillSelected(origin) || !unchanged() || !visibleInProject(command, projectId) || commandError(command))
      throw new Error("工作区或命令已变更，已取消填入。");
  };
  check();
  const existing = new Set(flow().snapshot.terminals.map(t => t.id));
  // Never pass a command at launch. terminal.create would execute it automatically.
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
  const { terminal } = await createOrdinaryTerminal(worktreeId, undefined, undefined, timeout);
  const { id, createdAt } = terminal;
  const verify = (t: TerminalSessionRecord) => {
    if (!id || !createdAt || existing.has(id) || t.id !== id || t.createdAt !== createdAt ||
        t.status !== "running" || t.worktreeId !== worktreeId || t.cwd !== origin.path ||
        t.linkedAgentSessionId !== undefined || flow().snapshot.agentSessions.some(s => s.activeTerminalId === id))
      throw new Error("无法确认新终端的归属，未填入。");
  };
  check();
  verify(terminal);
  // Snapshot and create response can arrive in either order. Wait for initial output
  // to settle (notably PSReadLine), without attaching or changing the source pane.
  let cursor = 0;
  while (!timeout.aborted) {
    check();
    const live = flow().snapshot.terminals.find(t => t.id === id);
    if (live) {
      verify(live);
      const state = await flow().dispatchCommand({ type: "terminal.read", terminalId: id, limit: 2 }, timeout);
      check();
      verify(state.terminal);
      if (state.lastInputAt !== undefined) throw new Error("新终端已有输入，已取消填入。");
      if (cursor && cursor === state.latestCursor) {
        const latest = flow().snapshot.terminals.find(t => t.id === id);
        if (!latest) break;
        verify(latest);
        await flow().dispatchCommand({
          type: "terminal.prefill", terminalId: id, createdAt, worktreeId, projectId, text: command.text,
        }, timeout);
        const current = flow().snapshot.terminals.find(t => t.id === id);
        if (!signal.aborted && stillSelected(origin) && current) {
          verify(current);
          flow().setActiveNav("workspace");
          desk().open(worktreeId, { kind: "terminal", id }, origin.index);
        }
        return;
      }
      cursor = state.latestCursor;
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error("新终端尚未就绪或已关闭，未填入。");
}
