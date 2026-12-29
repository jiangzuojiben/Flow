import { useEffect, useState } from "react";
import { ArrowUpRight, SquareTerminal } from "lucide-react";
import type { AppStateSnapshot, FlowCommandResultMap, TerminalSessionRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, focusActiveSurface } from "./actions";
import { worktreeName } from "./tabs";
import "./terminalResources.css";

type Reading = FlowCommandResultMap["terminal.resources"]["terminals"][number];

function destination(t: TerminalSessionRecord, snapshot: AppStateSnapshot) {
  const session = snapshot.agentSessions.find(s => s.activeTerminalId === t.id);
  if (session || t.linkedAgentSessionId !== undefined) {
    if (session?.id === t.linkedAgentSessionId && session?.worktreeId === t.worktreeId && session.surface === "cli")
      return { kind: "session", id: session.id } as const;
    return;
  }
  return { kind: "terminal", id: t.id } as const;
}

function jump(t: TerminalSessionRecord) {
  const { connected, snapshot } = flow();
  const current = snapshot.terminals.find(row => row.id === t.id && row.createdAt === t.createdAt &&
    row.status === "running" && row.worktreeId === t.worktreeId && row.linkedAgentSessionId === t.linkedAgentSessionId);
  const tab = current && destination(current, snapshot);
  if (!connected || !tab || !snapshot.worktrees.some(w => w.id === t.worktreeId)) return;
  flow().selectWorktree(t.worktreeId);
  desk().open(t.worktreeId, tab);
  requestAnimationFrame(() => {
    if (flow().selectedWorktreeId === t.worktreeId && !document.querySelector("dialog[open], .popup, .floating-terminal"))
      focusActiveSurface();
  });
}

function elapsed(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return "未知";
  const minutes = Math.floor(ms / 60000);
  return minutes >= 60 ? Math.floor(minutes / 60) + " 小时 " + minutes % 60 + " 分" :
    minutes ? minutes + " 分" : ms < 1000 ? "不足 1 秒" : Math.floor(ms / 1000) + " 秒";
}

function memory(bytes?: number) {
  if (!bytes || !Number.isSafeInteger(bytes) || bytes < 0) return "未知";
  return (bytes < 104858 ? "<0.1" : (bytes / 1048576).toFixed(1)) + " MiB";
}

export function TerminalResources() {
  const snapshot = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => s.connected);
  const server = useFlowStore(s => s.serverUrl);
  const [now, setNow] = useState(Date.now);
  const [readings, setReadings] = useState<Reading[]>([]);
  const terminals = snapshot.terminals.filter(t => t.status === "running");
  const ids = terminals.map(t => t.id).sort().join(",");
  useEffect(() => {
    setReadings([]);
    if (!connected || !ids) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    const refresh = async () => {
      const result = await flow().dispatchCommand({ type: "terminal.resources" }, signal).catch(() => undefined);
      if (signal.aborted) return;
      setReadings(result?.terminals ?? []);
      timer = window.setTimeout(refresh, 5000);
    };
    void refresh();
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => { controller.abort(); clearTimeout(timer); clearInterval(tick); };
  }, [server, connected, ids]);
  if (!terminals.length) return <p className="menu-note">{connected ? "没有正在运行的终端" : "终端状态未知"}</p>;
  const groups = new Map<string, TerminalSessionRecord[]>();
  for (const t of terminals) {
    if (!groups.has(t.worktreeId)) groups.set(t.worktreeId, []);
    groups.get(t.worktreeId)!.push(t);
  }
  return <div className="terminal-resources">
    <p className="menu-note">{connected ? "活动按最近输入或输出计算。内存仅含终端主进程。" : "上次连接的终端，当前状态未知。"}</p>
    {[...groups].map(([id, rows]) => {
      const wt = snapshot.worktrees.find(w => w.id === id);
      const project = snapshot.projects.find(p => p.id === wt?.projectId);
      const owner = (project?.name ?? "未知项目") + " / " + (wt ? worktreeName(wt) : "未知工作区");
      return <section key={id} aria-label={owner}>
        <header>{owner}<small dir="ltr">{wt?.path ?? id}</small></header>
        {rows.map(t => {
          const reading = connected && readings.find(r => r.id === t.id && r.createdAt === t.createdAt);
          const last = reading && reading.lastActivityAt;
          const lastTime = last && Number.isFinite(last) && last > 0 && last <= now ? new Date(last) : undefined;
          const session = snapshot.agentSessions.find(s => s.id === t.linkedAgentSessionId);
          const title = session ? session.title + " · CLI" : t.title;
          return <button key={t.id} type="button" role="menuitem" data-close
            disabled={!connected || !wt || !destination(t, snapshot)} title={t.cwd}
            aria-label={`跳回 ${owner} · ${wt?.path ?? id} · ${title} #${t.id.slice(0, 8)}`}
            aria-describedby={"terminal-stats-" + t.id}
            onClick={() => jump(t)}>
            <span><SquareTerminal size={14}/><strong className="truncate">{title}</strong>
              <small>#{t.id.slice(0, 8)}</small><ArrowUpRight size={14}/></span>
            <div id={"terminal-stats-" + t.id}>
              <small>运行 {connected ? elapsed(now - Date.parse(t.createdAt)) : "未知"} · 内存 {memory(reading ? reading.rssBytes : undefined)}</small>
              <small>最后活动 {lastTime ? lastTime.toLocaleString() : "未知"}</small>
            </div>
          </button>;
        })}
      </section>;
    })}
  </div>;
}
