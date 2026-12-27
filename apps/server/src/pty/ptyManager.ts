import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { InteractiveCliLaunchSpec } from "../adapters/types.js";
import * as pty from "node-pty";
import type { AgentProviderId, AgentSessionRecord, CliReturnWarning, TerminalSessionRecord } from "@flow/shared";
import { CliWorkTracker } from "./cliWork.js";
import { pinTerminalProcesses, type TerminalProcess } from "./terminalProcesses.js";

const MAX_SCROLLBACK_CHARS = 200_000;
const EXIT_NOTICE_TIMEOUT = 2_000;

interface ManagedPtyInstance {
  record: TerminalSessionRecord;
  ptyProcess: pty.IPty;
  scrollback: string;
  inputRevision: number;
  onDisconnect?: () => void;
  unconfirmedExit?: boolean;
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

function windowsAgent(proc: pty.IPty) {
  return (proc as pty.IPty & {
    _agent?: { _useConpty?: boolean; _useConptyDll?: boolean; _conoutSocketWorker?: { dispose?(): void } };
  })._agent;
}

function releaseOutputWorker(proc: pty.IPty) {
  // node-pty 1.1 on Windows leaves the conout worker alive if the shell
  // exits on its own or taskkill stops it without a final data event.
  if (process.platform !== "win32") return;
  windowsAgent(proc)?._conoutSocketWorker?.dispose?.();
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
      instance.onDisconnect?.();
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
    { warning: CliReturnWarning } | { finish: () => Promise<{ detachedTerminal?: boolean }> } {
    const terminal = session.activeTerminalId && this.sessions.get(session.activeTerminalId);
    if (!terminal) {
      // The runtime restarted or the terminal was already closed. There is
      // no managed process to stop, and a stored PID must never be targeted.
      if (token !== undefined) throw new Error("终端已变更，请重新返回聊天。");
      return { finish: async () => ({}) };
    }
    const { record, cli, confirmation } = terminal;
    if (record.worktreeId !== session.worktreeId || record.linkedAgentSessionId !== session.id ||
        cli && cli.provider !== session.providerId) {
      throw new Error("终端与当前会话不匹配，已保留终端。");
    }
    terminal.confirmation = undefined;
    // Only node-pty's bundled ConPTY backend releases the pseudoconsole
    // and waits for all attached clients to disconnect, not just the shell.
    const agent = windowsAgent(terminal.ptyProcess);
    const canObserveExit = process.platform !== "win32" || agent?._useConpty && agent._useConptyDll;
    const inspect = () => {
      if (!canObserveExit || terminal.unconfirmedExit) return { verdict: "unknown" as const };
      if (record.status === "exited") return { verdict: "exited" as const };
      return cli?.inspect() ?? { verdict: "unknown" as const };
    };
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
    const recheck = () => {
      if (this.sessions.get(record.id) !== terminal || sourceOf(inspect()) !== source ||
          expires !== undefined && expires <= Date.now()) {
        throw new Error("终端任务已变更或确认已过期，已保留终端。请重新返回聊天。");
      }
    };
    // Import may fail or take time. Recheck after a successful import, right
    // before closing, without yielding to another command between them.
    const finish = async () => {
      if (work.verdict === "exited") {
        recheck();
        // Preserve scrollback and any idle shell as an ordinary terminal tab.
        record.linkedAgentSessionId = undefined;
        terminal.cli = undefined;
        this.events.onLifecycleChange();
        return { detachedTerminal: true };
      }
      if (process.platform === "win32") {
        await this.closeVerifiedTerminal(terminal, work.tree, recheck);
      } else {
        recheck();
        this.closeSession(record.id);
      }
      return {};
    };
    return { finish };
  }

  private async closeVerifiedTerminal(terminal: ManagedPtyInstance, tree: TerminalProcess[], recheck: () => void) {
    const { record } = terminal;
    const pinned = pinTerminalProcesses(tree);
    if (!pinned) {
      terminal.cli = undefined;
      throw new Error("无法核实终端进程，已保留终端。可再次选择“返回聊天”另开聊天。");
    }
    try {
      recheck();
      if (!pinned.running()) throw new Error("终端任务已变更，已保留终端。请重新返回聊天。");
      // Never rediscover targets from a PID after authorization. A launcher
      // can exit while another client continues using the same ConPTY.
      record.pid = undefined;
      terminal.cli = undefined;
      terminal.unconfirmedExit = true;
      if (!pinned.stop()) throw new Error("终端任务已变更或未能结束，已保留终端。");
      const disconnected = await new Promise<boolean>(resolve => {
        if (record.status === "exited") return resolve(true);
        const timer = setTimeout(() => resolve(false), EXIT_NOTICE_TIMEOUT);
        terminal.onDisconnect = () => { clearTimeout(timer); resolve(true); };
      });
      // Closing the PTY or disposing its output worker here would also
      // disconnect an unapproved successor. A timeout never grants consent.
      // A closed pipe alone cannot authorize a later retry if an approved
      // process is still alive and may still be writing the conversation.
      terminal.unconfirmedExit = !pinned.exited();
      if (!disconnected || terminal.unconfirmedExit || this.sessions.get(record.id) !== terminal) {
        throw new Error("无法确认终端中的任务已全部退出，已保留终端。请检查任务或另开聊天。");
      }
      this.sessions.delete(record.id);
      this.events.onLifecycleChange();
    } finally {
      terminal.onDisconnect = undefined;
      pinned.release();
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
