import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { InteractiveCliLaunchSpec } from "../adapters/types.js";
import * as pty from "node-pty";
import type { AgentProviderId, AgentSessionRecord, CliReturnWarning, TerminalSessionRecord } from "@flow/shared";
import type { TerminalShellLaunch } from "./terminalShells.js";
import { CliWorkTracker } from "./cliWork.js";
import type { CliWriters } from "./cliWriters.js";
import type { CliRuntime } from "../system/cliRuntime.js";
import { createCmdJob } from "./cmdJob.js";
import { pinTerminalProcesses, terminalStart, terminalTree, trackRootMemory, type TerminalProcess } from "./terminalProcesses.js";

const MAX_SCROLLBACK_CHARS = 200_000;
const EXIT_NOTICE_TIMEOUT = 2_000;
const WRITER_UNKNOWN = "无法确认原 CLI 写入进程已全部退出。为避免重复写入，暂不能续接。可稍后重试或另开独立聊天。";

interface CliJobObservation {
  record: TerminalSessionRecord;
  job?: ReturnType<typeof createCmdJob> | null; // null when creation failed
}

interface ManagedPtyInstance extends CliJobObservation {
  ptyProcess: pty.IPty;
  scrollback: string;
  cursor: number;
  lastOutputAt: number;
  lastInputAt?: number;
  inputRevision: number;
  plainShell: boolean;
  rootMemory?: () => number | undefined;
  onDisconnect?: () => void;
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
  private detachedJobs = new Map<string, CliJobObservation>();

  constructor(
    private readonly events: PtyEvents,
    private readonly writers: CliWriters,
    private readonly runtime?: CliRuntime,
    public proxyEnv?: (baseEnv: Record<string, string | undefined>) => Record<string, string | undefined>,
  ) {}

  createSession(params: {
    worktreeId: string;
    cwd: string;
    worktreePath?: string;
    title?: string;
    command?: string;
    terminalShell?: TerminalShellLaunch;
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
    const isOrdinary = !native && params.linkedAgentSessionId === undefined;
    const ordinary = isOrdinary ? params.terminalShell : undefined;
    // Establish the observation job before any Windows provider can spawn
    // a writer. Direct executables can also launch detached children and
    // disappear before our first snapshot. Pass arguments outside the shell.
    // Never paste an executable or a user preference into shell history.
    const shell = !native ? ordinary ?? resolveDefaultShell() :
      process.platform === "win32"
        ? { file: process.execPath, args: [
          fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./cmdShim.ts" : "./cmdShim.js", import.meta.url)),
          native.file, ...native.args,
        ] }
        : { file: native.file, args: native.args };

    // Start the built-in Mock as the shell's first command. Sending it
    // during PowerShell/PSReadLine initialization can drop the whole line.
    const startMock = process.platform === "win32" && params.agentProviderId === "mock" && !native && params.command;
    if (startMock) shell.args.push("-NoProfile", "-NoExit", "-Command", startMock);
    const job = process.platform === "win32" && native ? createCmdJob(id) ?? null : undefined;
    const rawEnv: Record<string, string | undefined> = { ...(native?.env ?? process.env) };
    // A server started inside a Flow terminal must not leak that terminal's
    // identity or job ownership into a new shell.
    for (const key of Object.keys(rawEnv)) {
      if (/^FLOW_(?:SESSION_ID|WORKTREE_ID|WORKTREE_PATH|TERMINAL_ID|CLI_JOB|SERVER_PORT|RUNTIME_ID|MANAGED_SERVER)$/i.test(key))
        delete rawEnv[key];
    }
    const resolvedEnv = isOrdinary && this.proxyEnv ? this.proxyEnv(rawEnv) : rawEnv;
    const baseEnv = Object.fromEntries(
      Object.entries(resolvedEnv).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
    const options: pty.IBasePtyForkOptions = {
      name: "xterm-256color",
      cols,
      rows,
      cwd: params.cwd,
      env: {
        ...baseEnv,
        ...this.runtime?.environment(baseEnv, params.linkedAgentSessionId, params.worktreeId),
        // Git for Windows login shells otherwise change directories to HOME.
        ...(ordinary?.id === "git-bash" && { CHERE_INVOKING: "1" }),
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        FLOW_WORKTREE_ID: params.worktreeId,
        FLOW_WORKTREE_PATH: params.worktreePath ?? params.cwd,
        FLOW_TERMINAL_ID: id,
        ...(job && { FLOW_CLI_JOB: id }),
      },
    };
    let ptyProcess: pty.IPty;
    try { ptyProcess = spawnShell(shell, options); }
    catch (error) { job?.release(); throw error; }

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
      cursor: 0,
      lastOutputAt: Date.now(),
      inputRevision: 0,
      rootMemory: ptyProcess.pid ? trackRootMemory(ptyProcess.pid) : undefined,
      plainShell: !native && !params.command && !params.agentProviderId && params.linkedAgentSessionId === undefined,
      job,
      cli: params.agentProviderId && new CliWorkTracker(ptyProcess.pid, params.agentProviderId, native?.file, id),
    };
    this.sessions.set(id, instance);

    ptyProcess.onData((data) => {
      instance.cursor += data.length;
      instance.lastOutputAt = Date.now();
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
      if (instance.job === undefined && instance.record.linkedAgentSessionId) this.writers.launches.end(id);
      this.captureJob(instance);
      instance.onDisconnect?.();
      this.events.onExit(id, exitCode);
      this.events.onLifecycleChange();
    });

    if (!startMock && !native && params.command?.trim()) {
      const lineBreak = process.platform === "win32" ? "\r" : "\n";
      setTimeout(() => {
        if (this.sessions.has(id) && instance.record.status === "running") {
          this.write(id, `${params.command!.trim()}${lineBreak}`);
        }
      }, 150);
    }

    this.events.onLifecycleChange();
    return record;
  }

  /** Cursors are absolute UTF-16 offsets. A slow consumer can detect evicted output. */
  read(terminalId: string, cursor?: number, limit = 16000) {
    const session = this.sessions.get(terminalId);
    if (!session) throw new Error("找不到该终端，请重新列出终端。");
    const { scrollback, cursor: latestCursor, lastOutputAt } = session;
    if (!Number.isSafeInteger(limit) || limit < 2 || limit > MAX_SCROLLBACK_CHARS ||
        cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > latestCursor))
      throw new Error("无效的输出游标或长度。");
    const oldestCursor = latestCursor - scrollback.length;
    let start = Math.max(oldestCursor, cursor ?? latestCursor - limit);
    if (/[\uDC00-\uDFFF]/.test(scrollback.charAt(start - oldestCursor))) start++;
    let nextCursor = Math.min(start + limit, latestCursor);
    if (nextCursor > start && /[\uD800-\uDBFF]/.test(scrollback.charAt(nextCursor - oldestCursor - 1))) nextCursor--;
    return {
      terminal: { ...session.record }, data: scrollback.slice(start - oldestCursor, nextCursor - oldestCursor),
      oldestCursor, latestCursor, nextCursor, lastOutputAt, lastInputAt: session.lastInputAt,
      limited: (cursor ?? 0) < start || nextCursor < latestCursor,
    };
  }

  rename(terminalId: string, title: string) {
    const session = this.sessions.get(terminalId);
    if (!session || typeof title !== "string" || !title.trim() || title.length > 160 || /[\x00-\x1f]/.test(title))
      throw new Error("找不到终端或标题无效。");
    session.record.title = title.trim();
    this.events.onLifecycleChange();
    return { ...session.record };
  }

  getScrollback(terminalId: string): string {
    return this.sessions.get(terminalId)?.scrollback ?? "";
  }

  private captureJob(terminal: CliJobObservation, ending = terminal.record.status === "exited") {
    const { job, record } = terminal;
    if (job === undefined || !record.linkedAgentSessionId) return true;
    let members: number[] | undefined;
    try {
      members = job?.members(ending);
      if (ending && members?.length === 0 && !job?.empty()) members = undefined;
    } catch { /* Persist a failed native query as unknown membership. */ }
    this.writers.rememberJob(record.linkedAgentSessionId, record.id,
      members?.map(pid => ({ pid, started: terminalStart(pid) ?? "" })));
    if (!members) return false;
    if (!members.length && ending) {
      this.writers.launches.end(record.id);
      job?.release();
      terminal.job = undefined;
    }
    return true;
  }

  private refreshDetached() {
    // An alias can be the first session to retry after the last writer
    // exits. It must not need the disconnected tab to be focused first.
    for (const terminal of this.sessions.values()) {
      if (terminal.record.status === "exited" && terminal.job?.empty()) this.captureJob(terminal);
    }
    const observed: string[] = [];
    for (const [id, terminal] of this.detachedJobs) {
      if (!this.captureJob(terminal, true)) continue;
      if (terminal.job) observed.push(id);
      else this.detachedJobs.delete(id);
    }
    return observed;
  }

  registerCli(session: AgentSessionRecord) {
    const terminal = session.activeTerminalId && this.sessions.get(session.activeTerminalId);
    if (!terminal || terminal.record.linkedAgentSessionId !== session.id) return;
    this.writers.launches.begin(session, terminal.job !== undefined);
    this.observeCli(session);
  }

  ownsTranscript(session: AgentSessionRecord, id: string, birth: number) {
    return this.writers.launches.owns(session, id, birth);
  }

  // Share the transaction which persists the ID and imported messages,
  // without releasing any native handles before commit.
  bindCli(session: AgentSessionRecord) {
    this.writers.bind(session);
  }

  protectTurn(session: AgentSessionRecord, messageId: string) {
    return this.writers.protectTurn(session, messageId);
  }

  beginTurn(session: AgentSessionRecord, messageId: string) {
    return this.writers.launches.beginTurn(session, messageId);
  }

  bindTurn(
    messageId: string,
    session: Pick<AgentSessionRecord, "id" | "worktreeId" | "providerId">,
    nativeId: string
  ) {
    this.writers.launches.bindTurn(messageId, session, nativeId);
  }

  deferTurnBind(
    messageId: string,
    session: Pick<AgentSessionRecord, "id" | "worktreeId" | "providerId">,
    nativeId: string
  ) {
    this.writers.launches.deferTurnBind(messageId, session, nativeId);
  }

  // A sync can be the only observation before a launcher exits voluntarily.
  observeCli(session: AgentSessionRecord) {
    this.bindCli(session);
    if (process.platform !== "win32" || !session.activeTerminalId) return;
    const terminal = this.sessions.get(session.activeTerminalId);
    if (!terminal || terminal.record.linkedAgentSessionId !== session.id) return;
    this.captureJob(terminal);
    if (!terminal.ptyProcess.pid || !terminal.cli?.started || terminal.record.status !== "running") return;
    const tree = terminalTree(terminal.ptyProcess.pid);
    if (tree?.[0]?.started === terminal.cli.started) this.writers.remember(session, tree);
  }

  assertCanResume(session: AgentSessionRecord) {
    this.refreshDetached();
    const terminal = session.activeTerminalId && this.sessions.get(session.activeTerminalId);
    if (terminal && !this.captureJob(terminal)) throw new Error(WRITER_UNKNOWN);
    this.assertNoWriter(session);
  }

  // Recheck durable observations under the caller's SQLite write lock.
  // Never release a terminal's last handle inside a rollbackable operation.
  assertNoWriter(session: AgentSessionRecord) {
    if (this.writers.blocked(session)) throw new Error(WRITER_UNKNOWN);
  }

  // Check and write in one turn. Input from another client consumes this opportunity too.
  prefill(cmd: { terminalId: string; worktreeId: string; createdAt: string; text: string }, cwd: string) {
    const session = this.sessions.get(cmd.terminalId);
    if (!session?.plainShell || session.inputRevision || !session.cursor || session.record.status !== "running" ||
        session.record.createdAt !== cmd.createdAt || session.record.worktreeId !== cmd.worktreeId ||
        session.record.cwd !== cwd || session.record.linkedAgentSessionId !== undefined ||
        typeof cmd.text !== "string" || !cmd.text.trim() || cmd.text.length > 4096 ||
        /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(cmd.text))
      throw new Error("新终端不可用、已有输入或命令不是单行，未填入。");
    this.write(cmd.terminalId, cmd.text);
  }

  write(terminalId: string, data: string): void {
    const session = this.sessions.get(terminalId);
    if (session && session.record.status === "running") {
      session.inputRevision++;
      session.lastInputAt = Date.now();
      session.confirmation = undefined;
      session.cli?.input(data);
      session.ptyProcess.write(data);
    }
  }

  // This frame carries no arbitrary bytes. Identical pasted escape
  // sequences go through write() and revoke any pending confirmation.
  reportFocus(terminalId: string, focused: boolean) {
    const session = this.sessions.get(terminalId);
    if (session?.record.status === "running") session.ptyProcess.write(focused ? "\x1b[I" : "\x1b[O");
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

  cancelChatReturn(sessionId: string, terminalId: string, token: string) {
    const terminal = this.sessions.get(terminalId);
    // A late dismissal must not revoke a newer warning, even on this PTY.
    if (!terminal?.confirmation || terminal.record.linkedAgentSessionId !== sessionId ||
        terminal.confirmation.token !== token) return false;
    terminal.confirmation = undefined;
    return true;
  }

  // A confirmation belongs only to this PTY, conversation and process tree.
  prepareChatReturn(session: AgentSessionRecord, token?: string):
    { warning: CliReturnWarning } | { finish: () => Promise<{ detachedTerminal?: boolean }> } {
    this.refreshDetached();
    const terminal = session.activeTerminalId && this.sessions.get(session.activeTerminalId);
    if (!terminal) {
      // The runtime restarted or the terminal was already closed. There is
      // no managed process to stop, and a stored PID must never be targeted.
      if (token !== undefined) throw new Error("终端已变更，请重新返回聊天。");
      if (this.writers.blocked(session)) return { warning: { reason: "unknown" } };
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
      if (!canObserveExit) return { verdict: "unknown" as const };
      if (record.status === "exited") return { verdict: "exited" as const, tree: [] };
      return cli?.inspect() ?? { verdict: "unknown" as const };
    };
    const work = inspect();
    const current = work.verdict === "unknown" ? [] : work.tree;
    if (work.verdict === "unknown") this.observeCli(session);
    this.writers.remember(session, current);
    if (!this.captureJob(terminal) || this.writers.blocked(session, current)) {
      if (token !== undefined) throw new Error("终端任务已变更或确认已过期，已保留终端。");
      return { warning: { reason: "unknown" } };
    }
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
        this.writers.retire(record.id);
        record.linkedAgentSessionId = undefined;
        terminal.cli = undefined;
        this.events.onLifecycleChange();
        return { detachedTerminal: true };
      }
      if (process.platform === "win32") {
        await this.closeVerifiedTerminal(terminal, session, work.tree, recheck);
      } else {
        recheck();
        this.closeSession(record.id);
      }
      return {};
    };
    return { finish };
  }

  private async closeVerifiedTerminal(terminal: ManagedPtyInstance, session: AgentSessionRecord,
    tree: TerminalProcess[], recheck: () => void) {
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
      const stopped = pinned.stop(recheck);
      // On refusal the new task may be running under the original shell.
      // Record it before retiring the launch identity, without stopping it.
      if (!stopped) this.observeCli(session);
      record.pid = undefined;
      terminal.cli = undefined;
      if (!stopped) {
        throw new Error("终端任务已变更或无法安全结束，已保留终端。请检查任务或另开独立聊天。");
      }
      const disconnected = await new Promise<boolean>(resolve => {
        if (record.status === "exited") return resolve(true);
        const timer = setTimeout(() => resolve(false), EXIT_NOTICE_TIMEOUT);
        terminal.onDisconnect = () => { clearTimeout(timer); resolve(true); };
      });
      // Closing the PTY or disposing its output worker here would also
      // disconnect an unapproved successor. A timeout never grants consent.
      // A closed pipe alone cannot authorize a later retry if an approved
      // process is still alive and may still be writing the conversation.
      if (!disconnected || !pinned.exited() || this.sessions.get(record.id) !== terminal ||
          !this.captureJob(terminal) || terminal.job !== undefined || this.writers.blocked(session, tree)) {
        throw new Error("无法确认终端中的任务已全部退出，已保留终端。请检查任务或另开聊天。");
      }
      this.writers.retire(record.id);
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
    this.captureJob(session);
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
    // Closing an exited tab must not drop the only observation handle.
    this.captureJob(session, true);
    if (session.job) this.detachedJobs.set(terminalId, { record: session.record, job: session.job });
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

  resources() {
    return [...this.sessions.values()].filter(s => s.record.status === "running").map(s => ({
      id: s.record.id, createdAt: s.record.createdAt, rssBytes: s.record.pid ? s.rootMemory?.() : undefined,
      // lastOutputAt is initialized at creation, even before the first byte.
      lastActivityAt: s.cursor ? Math.max(s.lastOutputAt, s.lastInputAt ?? 0) : s.lastInputAt,
    }));
  }

  listSessions(): TerminalSessionRecord[] {
    return Array.from(this.sessions.values()).map((s) => ({ ...s.record }));
  }

  async disposeAll() {
    for (const id of Array.from(this.sessions.keys())) {
      this.closeSession(id);
    }
    const observed = this.refreshDetached();
    if (this.detachedJobs.size) {
      try { await this.writers.launches.handoff(observed); }
      finally {
        for (const { job } of this.detachedJobs.values()) job?.release();
        this.detachedJobs.clear();
      }
    }
  }
}
