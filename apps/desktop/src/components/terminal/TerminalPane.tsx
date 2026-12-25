import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Plus, TerminalSquare, X, Sparkles } from "lucide-react";
import type { AgentCliHealth, TerminalSessionRecord, WorktreeRecord } from "@flow/shared";
import { sendWsFrame, subscribePtyStream, useFlowStore } from "../../store/useFlowStore";

interface TerminalViewportProps {
  terminalId: string;
}

function TerminalViewport({ terminalId }: TerminalViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.25,
      fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, monospace',
      theme: {
        background: "#070b12",
        foreground: "#e2e8f0",
        cursor: "#22d3ee",
        selectionBackground: "rgba(34, 211, 238, 0.25)",
        black: "#0f172a",
        red: "#f43f5e",
        green: "#10b981",
        yellow: "#f59e0b",
        blue: "#3b82f6",
        magenta: "#a855f7",
        cyan: "#06b6d4",
        white: "#f1f5f9",
      },
      allowProposedApi: true,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);

    let receivedScrollback = false;

    const syncFit = () => {
      try {
        fitAddon.fit();
        if (term.cols > 5 && term.rows > 2) {
          sendWsFrame({
            kind: "pty.resize",
            terminalId,
            cols: term.cols,
            rows: term.rows,
          });
        }
      } catch {
        // Container hidden or zero-sized
      }
    };

    requestAnimationFrame(() => {
      try {
        fitAddon.fit();
      } catch {
        // Ignore initial layout race
      }
      sendWsFrame({
        kind: "pty.attach",
        terminalId,
        cols: term.cols,
        rows: term.rows,
      });
      term.focus();
    });

    const unsubPty = subscribePtyStream(terminalId, (ev) => {
      if (ev.type === "scrollback") {
        if (!receivedScrollback) {
          term.reset();
          term.write(ev.data);
          receivedScrollback = true;
        }
      } else if (ev.type === "output") {
        receivedScrollback = true;
        term.write(ev.data);
      } else if (ev.type === "exit") {
        term.writeln(`\r\n\x1b[90m[Process exited with code ${ev.exitCode}]\x1b[0m`);
      }
    });

    const inputDisp = term.onData((data) => {
      sendWsFrame({ kind: "pty.input", terminalId, data });
    });

    const resizeObs = new ResizeObserver(() => {
      syncFit();
    });
    resizeObs.observe(container);

    return () => {
      resizeObs.disconnect();
      inputDisp.dispose();
      unsubPty();
      term.dispose();
    };
  }, [terminalId]);

  return <div ref={containerRef} className="h-full w-full overflow-hidden bg-[#070b12] px-2 py-1.5" />;
}

interface TerminalPaneProps {
  worktree: WorktreeRecord;
  terminals: TerminalSessionRecord[];
  selectedTerminalId: string | null;
  installedAgents: AgentCliHealth[];
}

export function TerminalPane({
  worktree,
  terminals,
  selectedTerminalId,
  installedAgents,
}: TerminalPaneProps) {
  const { selectTerminal, dispatchCommand, refreshDiff } = useFlowStore();

  const handleSpawnTerminal = async (title?: string, command?: string) => {
    const { terminal } = await dispatchCommand({
      type: "terminal.create",
      worktreeId: worktree.id,
      title,
      command,
    });
    selectTerminal(terminal.id);
  };

  const handleCloseTerminal = async (terminalId: string) => {
    await dispatchCommand({ type: "terminal.close", terminalId });
    void refreshDiff(worktree.id);
  };

  const cliAgents = installedAgents.filter((a) => a.supportsInteractiveCli && a.installed);
  const activeTerminal =
    terminals.find((t) => t.id === selectedTerminalId) ?? terminals[0] ?? null;

  return (
    <div className="flex h-full flex-col bg-[#070b12]">
      {/* Terminal Multiplexer Tab Bar */}
      <div className="flex items-center justify-between border-b border-slate-800/80 bg-slate-900/70 px-2.5 py-1.5">
        <div className="flex items-center gap-1 overflow-x-auto">
          {terminals.map((t) => {
            const isSelected = activeTerminal?.id === t.id;
            return (
              <div
                key={t.id}
                onClick={() => selectTerminal(t.id)}
                className={`group flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1 text-xs transition ${
                  isSelected
                    ? "bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-500/30"
                    : "text-slate-400 hover:bg-slate-800/70 hover:text-slate-200"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    t.status === "running" ? "bg-emerald-400" : "bg-slate-500"
                  }`}
                />
                <span className="max-w-[160px] truncate font-medium">{t.title}</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleCloseTerminal(t.id);
                  }}
                  className="rounded p-0.5 text-slate-500 opacity-70 hover:bg-slate-700/70 hover:text-slate-200 group-hover:opacity-100"
                  title="Close terminal"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}

          <button
            type="button"
            onClick={() => void handleSpawnTerminal()}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-300 hover:bg-slate-800"
            title="New Shell Tab in this Worktree"
          >
            <Plus className="h-3.5 w-3.5 text-cyan-400" />
            <span>Shell</span>
          </button>
        </div>

        {/* Quick Agent CLI Launchers inside this isolated Git Worktree */}
        <div className="flex items-center gap-1.5">
          {cliAgents.map((agent) => (
            <button
              key={agent.providerId}
              type="button"
              onClick={() =>
                void handleSpawnTerminal(`${agent.displayName} CLI`, agent.providerId)
              }
              className="flex items-center gap-1 rounded-md border border-slate-700/80 bg-slate-800/60 px-2 py-1 text-[11px] font-medium text-slate-200 transition hover:border-cyan-500/50 hover:bg-cyan-500/10 hover:text-cyan-200"
              title={`Launch interactive ${agent.displayName} TUI in ${worktree.branch}`}
            >
              <Sparkles className="h-3 w-3 text-cyan-400" />
              <span>{agent.providerId}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Terminal Body */}
      <div className="relative flex-1 overflow-hidden">
        {activeTerminal ? (
          <TerminalViewport key={activeTerminal.id} terminalId={activeTerminal.id} />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-4 text-center px-6">
            <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
              <TerminalSquare className="h-8 w-8 text-cyan-400" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-200">
                Worktree 交互式 PTY 终端就绪
              </h3>
              <p className="mt-1 max-w-md text-xs text-slate-400">
                当前目录已物理隔离至 <code className="text-cyan-300">{worktree.path}</code>
                （分支 <code className="text-emerald-300">{worktree.branch}</code>）。
                可直接启动原生 PowerShell 或拉起本机已安装的 Claude / Codex / Gemini CLI。
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => void handleSpawnTerminal()}
                className="flex items-center gap-1.5 rounded-lg bg-cyan-500 px-3.5 py-2 text-xs font-semibold text-slate-950 transition hover:bg-cyan-400"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>打开终端 Shell</span>
              </button>
              {cliAgents.map((agent) => (
                <button
                  key={agent.providerId}
                  type="button"
                  onClick={() =>
                    void handleSpawnTerminal(`${agent.displayName} CLI`, agent.providerId)
                  }
                  className="flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-2 text-xs font-medium text-slate-200 transition hover:border-cyan-500/50 hover:text-cyan-200"
                >
                  <Sparkles className="h-3.5 w-3.5 text-cyan-400" />
                  <span>启动 {agent.displayName}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
