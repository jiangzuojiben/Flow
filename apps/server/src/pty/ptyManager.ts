import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { InteractiveCliLaunchSpec } from "../adapters/types.js";
import * as pty from "node-pty";
import type { AgentProviderId, AgentSessionRecord, CliReturnWarning, TerminalSessionRecord } from "@flow/shared";
import { CliWorkTracker } from "./cliWork.js";

const MAX_SCROLLBACK_CHARS = 200_000;

interface ManagedPtyInstance {
  record: TerminalSessionRecord;
  ptyProcess: pty.IPty;
  scrollback: string;
  inputRevision: number;
  cli?: CliWorkTracker;
  confirmation?: { token: string; source: string; expires: number };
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
    executable?: InteractiveCliLaunchSpec["executable"];
    cols?: number;
    rows?: number;
    linkedAgentSessionId?: string;
    agentProviderId?: AgentProviderId;
    launchWarning?: string;
  }): TerminalSessionRecord {
    const id = randomUUID();
    const cols = Math.max(20, params.cols ?? 110);
    const rows = Math.max(8, params.rows ?? 30);
    const native = params.executable;
    // Batch shims need Windows command-line escaping. Never paste an
    // executable or a user preference into the interactive shell's history.
    const shell = !native ? resolveDefaultShell() :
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
      inputRevision: 0,
      cli: params.agentProviderId && new CliWorkTracker(ptyProcess.pid, params.agentProviderId, native?.file, id),
    };
    this.sessions.set(id, instance);

    ptyProcess.onData((data) => {
      instance.scrollback += data;
      if (instance.scrollback.length > MAX_SCROLLBACK_CHARS) {
        instance.scrollback = instance.scrollback.slice(-MAX_SCROLLBACK_CHARS);
      }
      instance.cli?.observe(instance.scrollback);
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
      // xterm reports focus changes when a dialog opens or closes. Forward
      // them, but invalidate approval for any other input, including a frame
      // that contains both a focus report and keystrokes.
      if (data !== "\x1b[I" && data !== "\x1b[O") {
        session.inputRevision++;
        session.confirmation = undefined;
        session.cli?.input(data);
      }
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

  // A confirmation belongs only to this PTY, conversation and process tree.
  prepareChatReturn(session: AgentSessionRecord, token?: string):
    { warning: CliReturnWarning } | { finish: () => { detachedTerminal?: boolean } } {
    const terminal = session.activeTerminalId && this.sessions.get(session.activeTerminalId);
    if (!terminal) {
      // The runtime restarted or the terminal was already closed. There is
      // no managed process to stop, and a stored PID must never be targeted.
      if (token !== undefined) throw new Error("终端已变更，请重新返回聊天。");
      return { finish: () => ({}) };
    }
    const { record, cli, confirmation } = terminal;
    if (record.worktreeId !== session.worktreeId || record.linkedAgentSessionId !== session.id ||
        cli && cli.provider !== session.providerId) {
      throw new Error("终端与当前会话不匹配，已保留终端。");
    }
    terminal.confirmation = undefined;
    const inspect = () => record.status === "exited" ? { verdict: "exited" as const } :
      cli?.inspect() ?? { verdict: "unknown" as const };
    const work = inspect();
    const sourceOf = (probe: typeof work) =>
      JSON.stringify([session.providerSessionId, session.policy, terminal.inputRevision, probe]);
    const source = sourceOf(work);
    let expires: number | undefined;
    if (token !== undefined) {
      if (work.verdict !== "other" || !confirmation || confirmation.token !== token || confirmation.source !== source ||
          confirmation.expires <= Date.now()) throw new Error("终端任务已变更或确认已过期，已保留终端。请重新返回聊天。");
      expires = confirmation.expires;
    } else if (work.verdict === "unknown") {
      // The same shell can host a completely different task. Without a full
      // process identity there is no safe close token, even for the PTY handle.
      return { warning: { reason: "unknown" } };
    } else if (work.verdict === "other") {
      const token = randomUUID();
      terminal.confirmation = { token, source, expires: Date.now() + 60_000 };
      return { warning: { reason: work.verdict, token } };
    }
    // Import may fail or take time. Recheck after a successful import, right
    // before closing, without yielding to another command between them.
    const finish = () => {
      if (this.sessions.get(record.id) !== terminal || sourceOf(inspect()) !== source ||
          expires !== undefined && expires <= Date.now()) {
        throw new Error("终端任务已变更或确认已过期，已保留终端。请重新返回聊天。");
      }
      if (work.verdict === "exited") {
        // Preserve scrollback and any idle shell as an ordinary terminal tab.
        record.linkedAgentSessionId = undefined;
        terminal.cli = undefined;
        this.events.onLifecycleChange();
        return { detachedTerminal: true };
      }
      this.closeSession(record.id);
      return {};
    };
    return { finish };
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
