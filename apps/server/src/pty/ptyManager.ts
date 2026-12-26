import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { InteractiveCliLaunchSpec } from "../adapters/types.js";
import * as pty from "node-pty";
import type { TerminalSessionRecord } from "@flow/shared";
import type { TerminalShellLaunch } from "./terminalShells.js";

const MAX_SCROLLBACK_CHARS = 200_000;

interface ManagedPtyInstance {
  record: TerminalSessionRecord;
  ptyProcess: pty.IPty;
  scrollback: string;
}

export interface PtyEvents {
  onOutput: (terminalId: string, chunk: string) => void;
  onExit: (terminalId: string, exitCode: number) => void;
  onLifecycleChange: () => void;
}

function resolveDefaultShell(): { file: string; args: string[] } {
  if (process.platform === "win32") {
    try {
      execFileSync("where.exe", ["pwsh.exe"], { stdio: "ignore", windowsHide: true });
      return { file: "pwsh.exe", args: ["-NoLogo"] };
    } catch {
      return { file: "powershell.exe", args: ["-NoLogo"] };
    }
  }
  return { file: process.env.SHELL || "/bin/bash", args: [] };
}

function spawnShell(shell: ReturnType<typeof resolveDefaultShell>, options: pty.IBasePtyForkOptions) {
  if (process.platform === "win32") {
    try {
      // The bundled ConPTY releases the console when the shell exits.
      return pty.spawn(shell.file, shell.args, { ...options, useConpty: true, useConptyDll: true });
    } catch (error) {
      if (!/conpty\.dll|conpty\.node|ConptyCreatePseudoConsole/i.test(String(error))) throw error;
    }
  }
  return pty.spawn(shell.file, shell.args, options);
}

function releaseOutputWorker(proc: pty.IPty) {
  // node-pty 1.1 on Windows leaves the conout worker alive if the shell
  // exits on its own or taskkill stops it without a final data event.
  if (process.platform !== "win32") return;
  const windows = proc as pty.IPty & { _agent?: { _conoutSocketWorker?: { dispose?(): void } } };
  windows._agent?._conoutSocketWorker?.dispose?.();
}

export class PtySessionManager {
  private sessions = new Map<string, ManagedPtyInstance>();

  constructor(private readonly events: PtyEvents) {}

  createSession(params: {
    worktreeId: string;
    cwd: string;
    title?: string;
    command?: string;
    terminalShell?: TerminalShellLaunch;
    executable?: InteractiveCliLaunchSpec["executable"];
    cols?: number;
    rows?: number;
    linkedAgentSessionId?: string;
    launchWarning?: string;
  }): TerminalSessionRecord {
    const id = randomUUID();
    const cols = Math.max(20, params.cols ?? 110);
    const rows = Math.max(8, params.rows ?? 30);
    const native = params.executable;
    const ordinary = !native && params.linkedAgentSessionId === undefined ? params.terminalShell : undefined;
    // Batch shims need Windows command-line escaping. Never paste an
    // executable or a user preference into the interactive shell's history.
    const shell = !native ? ordinary ?? resolveDefaultShell() :
      process.platform === "win32" && /\.(bat|cmd)$/i.test(native.file)
        ? { file: process.execPath, args: [
          fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./cmdShim.ts" : "./cmdShim.js", import.meta.url)),
          native.file, ...native.args,
        ] }
        : { file: native.file, args: native.args };

    const ptyProcess = spawnShell(shell, {
      name: "xterm-256color",
      cols,
      rows,
      cwd: params.cwd,
      env: {
        ...((native?.env ?? process.env) as Record<string, string>),
        // Git for Windows login shells otherwise change directories to HOME.
        ...(ordinary?.id === "git-bash" && { CHERE_INVOKING: "1" }),
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        FLOW_WORKTREE_ID: params.worktreeId,
        FLOW_WORKTREE_PATH: params.cwd,
        FLOW_TERMINAL_ID: id,
      },
    });

    const record: TerminalSessionRecord = {
      id,
      worktreeId: params.worktreeId,
      title: params.title?.trim() || `Terminal (${shell.file.replace(/\.exe$/i, "")})`,
      shell: shell.file,
      cwd: params.cwd,
      pid: ptyProcess.pid,
      linkedAgentSessionId: params.linkedAgentSessionId,
      launchWarning: params.launchWarning,
      status: "running",
      cols,
      rows,
      createdAt: new Date().toISOString(),
    };

    const instance: ManagedPtyInstance = {
      record,
      ptyProcess,
      scrollback: "",
    };
    this.sessions.set(id, instance);

    ptyProcess.onData((data) => {
      instance.scrollback += data;
      if (instance.scrollback.length > MAX_SCROLLBACK_CHARS) {
        instance.scrollback = instance.scrollback.slice(-MAX_SCROLLBACK_CHARS);
      }
      this.events.onOutput(id, data);
    });

    ptyProcess.onExit(({ exitCode }) => {
      releaseOutputWorker(ptyProcess);
      if (!this.sessions.has(id)) return;
      instance.record.status = "exited";
      instance.record.exitCode = exitCode;
      this.events.onExit(id, exitCode);
      this.events.onLifecycleChange();
    });

    if (!native && params.command?.trim()) {
      const lineBreak = process.platform === "win32" ? "\r" : "\n";
      setTimeout(() => {
        if (this.sessions.has(id) && instance.record.status === "running") {
          ptyProcess.write(`${params.command!.trim()}${lineBreak}`);
        }
      }, 150);
    }

    this.events.onLifecycleChange();
    return record;
  }

  getScrollback(terminalId: string): string {
    return this.sessions.get(terminalId)?.scrollback ?? "";
  }

  write(terminalId: string, data: string): void {
    const session = this.sessions.get(terminalId);
    if (session && session.record.status === "running") {
      session.ptyProcess.write(data);
    }
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const session = this.sessions.get(terminalId);
    if (session && session.record.status === "running" && cols > 5 && rows > 2) {
      session.record.cols = cols;
      session.record.rows = rows;
      try {
        session.ptyProcess.resize(cols, rows);
      } catch {
        // Ignore transient ConPTY resize race
      }
    }
  }

  closeSession(terminalId: string): void {
    const session = this.sessions.get(terminalId);
    if (!session) return;
    if (session.record.status === "running") {
      try {
        if (process.platform === "win32" && session.record.pid) {
          // Kill entire Windows process tree cleanly without triggering node-pty's conpty_console_list_agent AttachConsole race
          execFileSync("taskkill.exe", ["/PID", String(session.record.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
        } else {
          session.ptyProcess.kill();
        }
      } catch {
        // The process may already be gone. Also handle a missing taskkill.
        if (process.platform === "win32") {
          try { session.ptyProcess.kill(); } catch { /* already closed */ }
        }
      }
    }
    releaseOutputWorker(session.ptyProcess);
    this.sessions.delete(terminalId);
    this.events.onLifecycleChange();
  }

  closeForWorktree(worktreeId: string): void {
    for (const [id, session] of this.sessions.entries()) {
      if (session.record.worktreeId === worktreeId) {
        this.closeSession(id);
      }
    }
  }

  listSessions(): TerminalSessionRecord[] {
    return Array.from(this.sessions.values()).map((s) => ({ ...s.record }));
  }

  disposeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.closeSession(id);
    }
  }
}
