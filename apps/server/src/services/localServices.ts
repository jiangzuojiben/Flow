import type { LocalService, LocalServiceScan, TerminalSessionRecord } from "@flow/shared";
import { readListeners, type Listener, type ProcessTable } from "./listeners.js";

type Terminal = Pick<TerminalSessionRecord, "pid" | "id" | "worktreeId" | "createdAt" | "status">;

function owner(pid: number, roots: Map<number, Terminal | undefined>, { parents, started }: ProcessTable) {
  const chain = new Set<number>();
  while (pid > 0 && parents.has(pid) && !chain.has(pid)) {
    chain.add(pid);
    const terminal = roots.get(pid);
    if (roots.has(pid)) {
      if (!terminal) return;
      if (started) {
        let child = Infinity;
        for (const member of chain) {
          const birth = started(member);
          if (birth === undefined || birth > child) return;
          child = birth;
        }
        if (child > Date.parse(terminal.createdAt)) return;
      }
      return terminal;
    }
    pid = parents.get(pid)!;
  }
}

export function attributeServices(
  listeners: Listener[], processes: ProcessTable, terminals: Terminal[], protectedPorts: number[],
): LocalServiceScan {
  const roots = new Map<number, Terminal | undefined>();
  for (const terminal of terminals) {
    if (terminal.status !== "running" || !terminal.pid) continue;
    roots.set(terminal.pid, roots.has(terminal.pid) ? undefined : terminal);
  }
  // Two processes can share a bind, or a specific bind can shadow a wildcard.
  // Never offer the address when we cannot identify a unique listener.
  const endpoints = new Map<string, Listener>();
  for (const row of listeners) {
    if (protectedPorts.includes(row.port)) continue;
    const key = row.host + ":" + row.port;
    const other = endpoints.get(key);
    endpoints.set(key, other && other.pid !== row.pid ? { ...row, pid: 0 } : row);
  }
  const services = new Map<string, LocalService>();
  const unassigned = new Set<number>();
  for (const row of endpoints.values()) {
    const terminal = owner(row.pid, roots, processes);
    if (!terminal) {
      unassigned.add(row.port);
      continue;
    }
    // Prefer IPv4 for a dual-stack listener. Distinct processes may own the
    // same port on different address families.
    const key = row.pid + ":" + row.port;
    if (row.host === "127.0.0.1" || !services.has(key)) {
      services.set(key, { ...row, terminalId: terminal.id, worktreeId: terminal.worktreeId });
    }
  }
  return {
    services: [...services.values()].sort((a, b) => a.port - b.port || a.host.localeCompare(b.host)),
    unassignedPorts: unassigned.size,
  };
}

export function createServiceScanner(terminals: () => Terminal[], runtimePort: number) {
  let pending: Promise<LocalServiceScan> | undefined;
  async function scan() {
    try {
      const running = new Set(terminals().filter(t => t.status === "running" && t.pid).map(t => t.id));
      const { listeners, processes } = await readListeners(running.size > 0);
      const live = terminals().filter(t => running.has(t.id));
      return attributeServices(listeners, processes, live, [runtimePort, Number(process.env.FLOW_RENDERER_PORT)]);
    } catch {
      // execFile errors can include machine-specific process output.
      throw new Error("无法读取本机监听端口或进程归属，请检查系统权限和网络工具。");
    }
  }
  return async (fresh = false) => {
    // Never confirm a click with a listener sample taken before that click.
    if (fresh && pending) await pending;
    return pending ??= scan().finally(() => { pending = undefined; });
  };
}
