import { useFlowStore } from "../store/useFlowStore";
import { createOrdinaryTerminal, desk, flow, notice } from "./actions";
import { useDesk } from "./desk";
import { absolutePath } from "./fileTree";
import { commandWorkspace, stillSelected } from "./newTerminalCommand";

export async function directoryTerminal(worktreeId: string, cwd: string) {
  const origin = commandWorkspace(worktreeId, desk().layouts[worktreeId]?.focused ?? -1);
  if (!origin) throw new Error("工作区已变更，请重新选择目录。");
  const existing = new Set(flow().snapshot.terminals.map(t => t.id));
  const controller = new AbortController();
  const invalidate = () => { if (!stillSelected(origin)) controller.abort(); };
  const stopFlow = useFlowStore.subscribe(invalidate);
  const stopDesk = useDesk.subscribe(invalidate);
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
    const { terminal } = await createOrdinaryTerminal(worktreeId, undefined, undefined, signal, cwd);
    if (signal.aborted || !stillSelected(origin)) return;
    const { id, createdAt } = terminal;
    const live = flow().snapshot.terminals.find(t => t.id === id);
    if (!id || !createdAt || existing.has(id) || flow().snapshot.agentSessions.some(s => s.activeTerminalId === id) ||
        [terminal, live].some(t => t && (t.createdAt !== createdAt || t.status !== "running" ||
          t.worktreeId !== worktreeId || t.linkedAgentSessionId !== undefined || t.cwd !== absolutePath(origin.path, cwd))))
      throw new Error("无法确认新终端的工作目录或归属。");
    desk().open(worktreeId, { kind: "terminal", id }, origin.index);
    notice("终端启动目录 · " + terminal.cwd);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    stopFlow();
    stopDesk();
  }
}
