import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { CliWorkTracker } from "../pty/cliWork.js";
import { CliWriters } from "../pty/cliWriters.js";
import { initialCmdTree } from "../pty/cmdJob.js";
import { hasExited, pinTerminalProcesses, terminalTree } from "../pty/terminalProcesses.js";

// No test PID may reach taskkill. Use the real manager, RPC, SQLite and
// transcript resolver with a controlled process table and in-memory PTY.
const pty = vi.hoisted(() => ({
  pid: 0, write: vi.fn(), kill: vi.fn(),
  _agent: { _useConpty: true, _useConptyDll: true },
  onData: vi.fn<(fn: (text: string) => void) => void>(),
  onExit: vi.fn<(fn: (info: { exitCode: number }) => void) => void>(),
}));
const handles = vi.hoisted(() => ({ running: vi.fn(), stop: vi.fn(), exited: vi.fn(), release: vi.fn() }));
vi.mock("node-pty", () => ({ spawn: () => pty }));
vi.mock("../pty/cmdJob.js", () => ({ initialCmdTree: vi.fn() }));
vi.mock("../pty/terminalProcesses.js", () => ({
  terminalStart: () => "start", terminalTree: vi.fn(), hasExited: vi.fn(() => false), pinTerminalProcesses: vi.fn(() => handles),
}));

const shell = { pid: 0, parent: 900, name: "pwsh", started: "start" };
const agent = { pid: 10, parent: 0, name: "node", started: "original" };
const task = { ...agent, started: "replacement" };
const tree = vi.mocked(terminalTree);
const windows = process.platform === "win32";
const stop = windows ? handles.stop : pty.kill;

it("pins the original native program and detects a replacement behind a launcher", () => {
  const host = { ...shell, name: windows ? "node" : "codex" };
  const chain = windows ? [host, { ...agent, name: "cmd" }, { ...agent, pid: 11, parent: 10 },
    { ...agent, name: "codex", pid: 12, parent: 11 }] : [host];
  const tracker = new CliWorkTracker(host.pid, "codex", windows ? "codex.cmd" : "codex", "terminal");
  vi.mocked(initialCmdTree).mockReturnValueOnce(true).mockReturnValue(false);
  tree.mockReturnValue(chain);
  tracker.observe("ready");
  expect(tracker.inspect().verdict).toBe("agent");
  tree.mockReturnValue(windows ? [...chain.slice(0, -1), { ...chain.at(-1)!, started: "new" }] :
    [{ ...host, name: "editor" }]);
  expect(tracker.inspect().verdict).toBe(windows ? "other" : "unknown");
  tree.mockReturnValue([{ ...host, started: "recycled" }]);
  expect(() => tracker.inspect()).toThrow(/终端进程已变更/);
});

it.runIf(process.platform === "win32")("does not promote the first visible node task without launch evidence", () => {
  tree.mockReturnValue([{ ...shell, name: "node" }, { ...agent, name: "cmd" }, { ...task, pid: 11, parent: 10 }]);
  const tracker = new CliWorkTracker(shell.pid, "claude", "claude.cmd", "terminal");
  vi.mocked(initialCmdTree).mockReturnValue(undefined);
  tracker.observe("B is the first visible task");
  expect(tracker.inspect()).toEqual({ verdict: "unknown" });
  expect(initialCmdTree).toHaveBeenLastCalledWith("terminal", [0, 10, 11]);
  vi.mocked(initialCmdTree).mockReturnValue(false);
  expect(tracker.inspect().verdict).toBe("other");
});

describe("CLI return admission", () => {
  let server: FlowServerHandle;
  let root: string;
  let worktreeId: string;
  let sessionId: string;
  let terminalId: string;
  const back = (confirmTerminalClose?: string) => server.executeCommand({
    type: "session.switchSurface", sessionId, targetSurface: "chat", confirmTerminalClose,
  });
  const current = () => server.store.getAgentSession(sessionId)!;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "flow-cli-return-"));
    mkdirSync(join(root, "fixture"));
    server = await createFlowServer({ dataDir: root, port: 0 });
    const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath: join(root, "fixture") });
    worktreeId = mainWorktree.id;
  });
  afterAll(async () => {
    await server?.close();
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(hasExited).mockReturnValue(false);
    handles.running.mockReturnValue(true);
    handles.stop.mockImplementation(() => {
      pty.onExit.mock.calls[0][0]({ exitCode: 1 });
      return true;
    });
    handles.exited.mockReturnValue(true);
    tree.mockReturnValue([shell, agent]);
    const created = await server.executeCommand({ type: "session.create", worktreeId, providerId: "mock", surface: "cli" });
    sessionId = created.session.id;
    terminalId = created.terminal!.id;
    pty.onData.mock.calls[0][0]("mock-cli> ");
    tree.mockClear();
  });
  afterEach(() => {
    if (windows) expect(pty.kill).not.toHaveBeenCalled();
  });

  it.runIf(windows)("does not clear an unreadable new job member using the previous holder of that PID", () => {
    const guard = new CliWriters(server.store);
    guard.remember(current(), [{ pid: 41, started: "100" }]);
    guard.rememberJob(sessionId, terminalId, [{ pid: 41, started: "" }]);
    vi.mocked(hasExited).mockImplementation(p => p.started === "100");
    expect(guard.blocked(current())).toBe(true);
    expect(hasExited).toHaveBeenCalledWith({ pid: 41, started: "" });
    guard.rememberJob(sessionId, terminalId, [{ pid: 41, started: "101" }]);
    expect(guard.blocked(current())).toBe(true);
    vi.mocked(hasExited).mockReturnValue(true);
    expect(guard.blocked(current())).toBe(false);
  });

  it("closes only the original launch, once", async () => {
    expect((await back()).session.surface).toBe("chat");
    expect((await back()).session.surface).toBe("chat");
    expect(stop).toHaveBeenCalledTimes(1);
    if (windows) {
      expect(pinTerminalProcesses).toHaveBeenCalledWith([shell, agent]);
      expect(handles.release).toHaveBeenCalledTimes(1);
    }
  });

  it.runIf(windows)("refuses a backend that cannot observe the last console client", async () => {
    pty._agent._useConptyDll = false;
    try {
      expect((await back()).terminalWarning).toEqual({ reason: "unknown" });
      expect(pinTerminalProcesses).not.toHaveBeenCalled();
      expect(current().activeTerminalId).toBe(terminalId);
    } finally { pty._agent._useConptyDll = true; }
  });

  it.runIf(windows)("does not fall back to a PTY kill when handles cannot be obtained", async () => {
    vi.mocked(pinTerminalProcesses).mockReturnValueOnce(undefined);
    await expect(back()).rejects.toThrow(/已保留终端/);
    expect(current().surface).toBe("cli");
    expect(stop).not.toHaveBeenCalled();
    expect(server.ptys.listSessions().some(t => t.id === terminalId)).toBe(true);
    expect((await back()).terminalWarning).toEqual({ reason: "unknown" });
  });

  it.runIf(windows)("aborts before stopping any handle if a verified process has already gone", async () => {
    handles.running.mockReturnValueOnce(false);
    await expect(back()).rejects.toThrow(/已保留终端/);
    expect(stop).not.toHaveBeenCalled();
    expect(handles.release).toHaveBeenCalledTimes(1);
    expect(current().activeTerminalId).toBe(terminalId);
  });

  it.runIf(windows)("requires confirmed process exit even if the output pipe closes", async () => {
    handles.exited.mockReturnValueOnce(false);
    await expect(back()).rejects.toThrow(/已保留终端/);
    expect(current().activeTerminalId).toBe(terminalId);
    expect(current().surface).toBe("cli");
    expect(handles.release).toHaveBeenCalledTimes(1);
    expect((await back()).terminalWarning).toEqual({ reason: "unknown" });
    await expect(server.executeCommand({ type: "session.send", sessionId, prompt: "blocked" })).rejects.toThrow(/已保留终端/);
    expect(server.sessions.listMessages(sessionId)).toEqual([]);
  });

  it.runIf(windows)("blocks every writer after console exit until the last process exits, including native aliases", async () => {
    const alias = (await server.executeCommand({ type: "session.create", worktreeId, providerId: "mock" })).session;
    server.store.updateAgentSession(alias.id, { providerSessionId: current().providerSessionId!.toUpperCase() });
    const reconnect = (id = sessionId) => server.executeCommand({
      type: "session.switchSurface", sessionId: id, targetSurface: "cli",
    });
    handles.exited.mockReturnValueOnce(false);
    await expect(back()).rejects.toThrow(/已保留终端/);
    vi.mocked(hasExited).mockImplementation(p => p.pid !== agent.pid);
    expect(server.ptys.listSessions().find(t => t.id === terminalId)?.status).toBe("exited");
    await Promise.all([reconnect(), reconnect(), reconnect(alias.id),
      server.sessions.sendMessage(alias.id, "blocked"),
      server.sessions.sendMessage(alias.id, "queued", [], "unused"),
      server.sessions.manageQueue(alias.id, { action: "add", prompt: "blocked" }),
      server.sessions.manageQueue(alias.id, { action: "resume" }),
    ].map(attempt => expect(attempt).rejects.toThrow(/避免重复写入/)));
    expect((await back()).terminalWarning).toEqual({ reason: "unknown" });
    expect(server.sessions.listMessages(alias.id)).toEqual([]);
    expect(current().activeTerminalId).toBe(terminalId);
    expect(pty.onExit).toHaveBeenCalledTimes(1);
    expect(hasExited).toHaveBeenCalledWith({ pid: agent.pid, started: agent.started });
    vi.mocked(hasExited).mockReturnValue(true);
    expect((await back()).session.surface).toBe("chat");
    expect((await reconnect()).terminal!.id).not.toBe(terminalId);
    expect(pty.onExit).toHaveBeenCalledTimes(2);
  });

  it.runIf(windows)("checks cancelled observations even after the terminal tab disappears", async () => {
    tree.mockReturnValue([shell, task]);
    expect((await back()).terminalWarning?.reason).toBe("other");
    pty.onExit.mock.calls[0][0]({ exitCode: 0 });
    await server.executeCommand({ type: "terminal.close", terminalId });
    expect((await back()).terminalWarning).toEqual({ reason: "unknown" });
    await expect(server.executeCommand({ type: "session.switchSurface", sessionId, targetSurface: "cli" }))
      .rejects.toThrow(/避免重复写入/);
    expect(stop).not.toHaveBeenCalled();
    vi.mocked(hasExited).mockReturnValue(true);
    expect((await back()).session.surface).toBe("chat");
  });

  it.runIf(windows)("keeps the PTY and conversation isolated after a partial stop", async () => {
    handles.stop.mockReturnValueOnce(false);
    await expect(back()).rejects.toThrow(/已保留终端/);
    server.ptys.write(terminalId, "ping");
    expect(pty.write).toHaveBeenLastCalledWith("ping");
    expect((await back()).terminalWarning).toEqual({ reason: "unknown" });
    expect(current().surface).toBe("cli");
    expect(handles.release).toHaveBeenCalledTimes(1);
  });

  it.runIf(windows)("holds the CLI lock until disconnect and rejects concurrent writes and replay", async () => {
    tree.mockReturnValue([shell, task]);
    const { terminalWarning } = await back();
    handles.stop.mockReturnValueOnce(true);
    const pending = back(terminalWarning!.token);
    expect(handles.stop).toHaveBeenCalledTimes(1);
    expect(pinTerminalProcesses).toHaveBeenCalledWith([shell, task]);
    await expect(back(terminalWarning!.token)).rejects.toThrow(/正在返回聊天/);
    await expect(server.executeCommand({ type: "session.switchSurface", sessionId, targetSurface: "cli" }))
      .rejects.toThrow(/正在返回聊天/);
    await expect(server.executeCommand({ type: "session.delete", sessionId })).rejects.toThrow(/正在返回聊天/);
    await expect(server.sessions.manageQueue(sessionId, { action: "resume" })).rejects.toThrow(/聊天/);
    await expect(server.sessions.sendMessage(sessionId, "queued", [], "pending")).rejects.toThrow(/聊天/);
    await expect(server.executeCommand({ type: "session.send", sessionId, prompt: "blocked" })).rejects.toThrow(/正在返回聊天/);
    expect(server.sessions.listMessages(sessionId)).toEqual([]);
    expect(current().surface).toBe("cli");
    pty.onExit.mock.calls[0][0]({ exitCode: 1 });
    expect((await pending).session.surface).toBe("chat");
    expect(handles.stop).toHaveBeenCalledTimes(1);
    expect(handles.release).toHaveBeenCalledTimes(1);
  });

  it.each(["idle shell", "PTY exit"])("keeps scrollback as an ordinary terminal after %s", async mode => {
    if (mode === "PTY exit") pty.onExit.mock.calls[0][0]({ exitCode: 0 });
    else tree.mockReturnValue([shell]);
    const result = await back();
    expect(result.detachedTerminal).toBe(true);
    expect(result.session.surface).toBe("chat");
    expect(result.session.activeTerminalId).toBeUndefined();
    const kept = server.ptys.listSessions().find(t => t.id === terminalId)!;
    expect(kept.linkedAgentSessionId).toBeUndefined();
    expect(server.ptys.getScrollback(terminalId)).toContain("mock-cli>");
    expect(stop).not.toHaveBeenCalled();
  });

  it("does not race another alias after the original CLI hands off to structured chat", async () => {
    const { session: alias } = await server.executeCommand({
      type: "session.create", worktreeId, providerId: "mock", surface: "chat",
    });
    await back();
    server.store.updateAgentSession(alias.id, { providerSessionId: current().providerSessionId!.toUpperCase() });
    await server.sessions.sendMessage(sessionId, "writing");
    try {
      const attempts = [
        server.sessions.sendMessage(alias.id, "blocked"),
        server.sessions.manageQueue(alias.id, { action: "add", prompt: "blocked" }),
        server.sessions.manageQueue(alias.id, { action: "resume" }),
        server.sessions.switchSurface(alias.id, "cli"),
      ];
      await Promise.all(attempts.map(p => expect(p).rejects.toThrow(/避免重复写入/)));
      expect(server.sessions.listMessages(alias.id)).toEqual([]);
      expect(pty.onExit).toHaveBeenCalledTimes(1);
    } finally {
      server.sessions.abortTurn(sessionId);
      server.sessions.abortTurn(alias.id);
    }
  });

  it.runIf(windows)("keeps the native writer exclusive when a late runtime resets the displayed turn status", async () => {
    await back();
    const { session: alias } = await server.sessions.createSession({ worktreeId, providerId: "mock", surface: "chat" });
    const other = server.store.updateAgentSession(alias.id, { providerSessionId: current().providerSessionId!.toUpperCase() });
    await server.sessions.sendMessage(sessionId, "still writing");
    const peer = new CliWriters(server.store);
    try {
      await server.sessions.manageQueue(sessionId, { action: "add", prompt: "local follow-up" });
      server.store.recoverInterruptedWork(() => {});
      expect(current().status).toBe("idle");
      expect(peer.blocked(current())).toBe(true);
      expect(peer.blocked(other)).toBe(true);
      await expect(server.sessions.sendMessage(alias.id, "blocked")).rejects.toThrow(/避免重复写入/);
      await expect(server.sessions.manageQueue(alias.id, { action: "resume" })).rejects.toThrow(/避免重复写入/);
      await expect(server.sessions.switchSurface(alias.id, "cli")).rejects.toThrow(/避免重复写入/);
      expect(server.sessions.listMessages(alias.id)).toEqual([]);
      expect(pty.onExit).toHaveBeenCalledTimes(1);
    } finally {
      server.sessions.abortTurn(sessionId);
      server.sessions.abortTurn(alias.id);
    }
    await vi.waitFor(() => expect(peer.blocked(other)).toBe(false));
    expect(peer.blocked(current())).toBe(false);
  });

  it("obtains the shared writer lock before launching a replacement CLI", async () => {
    await back();
    const prior = server.ptys.listSessions();
    expect(prior.some(t => t.linkedAgentSessionId === sessionId)).toBe(false);
    const peer = new DatabaseSync(server.store.db.location()!);
    try {
      peer.exec("BEGIN IMMEDIATE");
      await expect(server.sessions.switchSurface(sessionId, "cli")).rejects.toThrow(/避免重复写入/);
      expect(pty.onExit).toHaveBeenCalledTimes(1); // The original PTY only.
      expect(server.ptys.listSessions()).toEqual(prior);
      expect(current().surface).toBe("chat");
      peer.exec("ROLLBACK");
      expect((await server.sessions.switchSurface(sessionId, "cli")).terminal).toBeDefined();
      expect(pty.onExit).toHaveBeenCalledTimes(2);
    } finally { peer.close(); }
  });

  it.runIf(windows)("serializes the first retry with an observer publishing the end of a job", async () => {
    pty.onExit.mock.calls[0][0]({ exitCode: 0 });
    server.ptys.closeSession(terminalId);
    server.store.db.prepare("UPDATE cli_launches SET tracked = 1, ended_at = NULL WHERE terminal_id = ?").run(terminalId);
    // Hold the real write lock in another connection until the retry starts.
    const gate = new Int32Array(new SharedArrayBuffer(8));
    const peer = new Worker(`
      const { workerData: { database, terminalId, gate }, parentPort } = require("node:worker_threads");
      const db = new (require("node:sqlite").DatabaseSync)(database);
      db.exec("BEGIN IMMEDIATE");
      db.prepare("UPDATE cli_launches SET ended_at = ? WHERE terminal_id = ?").run(Date.now(), terminalId);
      parentPort.postMessage("publishing");
      Atomics.wait(gate, 0, 0, 5000);
      Atomics.wait(gate, 1, 0, 60);
      db.exec("COMMIT");
      db.close();
    `, { eval: true, workerData: { database: server.store.db.location(), terminalId, gate } });
    const exited = once(peer, "exit");
    try {
      await once(peer, "message");
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      expect((await back()).session.surface).toBe("chat");
      expect(pty.onExit).toHaveBeenCalledTimes(1);
      expect(stop).not.toHaveBeenCalled();
    } finally {
      expect(await exited).toEqual([0]);
    }
  });

  it("cannot leave an unrecorded initial CLI running while a peer is attributing a transcript", async () => {
    const prior = server.ptys.listSessions();
    const peer = new DatabaseSync(server.store.db.location()!);
    const launch = () => server.sessions.createSession({ worktreeId, providerId: "mock", surface: "cli" });
    try {
      peer.exec("BEGIN IMMEDIATE");
      await expect(back()).rejects.toThrow(/避免重复写入/);
      expect(current().surface).toBe("cli");
      await expect(launch()).rejects.toThrow(/避免重复写入/);
      expect(pty.onExit).toHaveBeenCalledTimes(1);
      expect(server.ptys.listSessions()).toEqual(prior);
      peer.exec("ROLLBACK");
      const next = await launch();
      expect(pty.onExit).toHaveBeenCalledTimes(2);
      expect(peer.prepare("SELECT session_id FROM cli_launches WHERE terminal_id = ?")
        .get(next.terminal!.id)?.session_id).toBe(next.session.id);
    } finally { peer.close(); }
  });

  it("does not publish a partial import if saving the session identity fails", async () => {
    const before = current();
    const path = join(root, "mock-transcripts", before.providerSessionId + ".jsonl");
    writeFileSync(path, JSON.stringify({ role: "user", content: "private turn" }) + "\n");
    const fail = vi.spyOn(server.store, "updateAgentSession").mockImplementationOnce(() => {
      throw new Error("failed to bind");
    });
    try {
      expect(() => server.sessions.syncTranscriptFromDisk(sessionId)).toThrow("failed to bind");
      expect(server.sessions.listMessages(sessionId)).toEqual([]);
      expect(current()).toEqual(before);
    } finally { fail.mockRestore(); }
    expect(server.sessions.syncTranscriptFromDisk(sessionId).importedCount).toBe(1);
    expect(server.sessions.syncTranscriptFromDisk(sessionId).importedCount).toBe(0);
  });

  it("does not confuse a reused node PID with the original process or mutate a cancelled session", async () => {
    tree.mockReturnValue([shell, task]);
    const before = current();
    writeFileSync(join(root, "mock-transcripts", before.providerSessionId + ".jsonl"),
      JSON.stringify({ role: "user", content: "offline test" }) + "\n");
    const { terminalWarning } = await back();
    expect(terminalWarning).toEqual({ reason: "other", token: expect.any(String) });
    expect(current()).toEqual(before);
    expect(server.sessions.listMessages(sessionId)).toEqual([]);
    expect(stop).not.toHaveBeenCalled();
    const result = await back(terminalWarning!.token);
    expect(result.session.surface).toBe("chat");
    expect(result.importedCount).toBe(1);
    expect(stop).toHaveBeenCalledTimes(1);
    await expect(back(terminalWarning!.token)).rejects.toThrow(/状态已变更/);
  });

  it("never grants close authority from root start time alone, including sends and queued messages", async () => {
    tree.mockReturnValue(undefined);
    await expect(server.executeCommand({ type: "session.send", sessionId, prompt: "test" })).rejects.toThrow(/返回聊天/);
    await expect(server.executeCommand({ type: "session.queue", sessionId, operation: { action: "add", prompt: "test" } }))
      .rejects.toThrow(/聊天/);
    await expect(server.executeCommand({ type: "session.queue", sessionId, operation: { action: "resume" } }))
      .rejects.toThrow(/聊天/);
    await expect(server.sessions.sendMessage(sessionId, "queued", [], "queued-id")).rejects.toThrow(/聊天/);
    expect(server.sessions.listMessages(sessionId)).toEqual([]);
    const { terminalWarning } = await back();
    expect(terminalWarning).toEqual({ reason: "unknown" });
    await expect(back("forged")).rejects.toThrow(/确认/);
    expect(current().surface).toBe("cli");
    expect(stop).not.toHaveBeenCalled();
  });

  it.each(["before confirmation", "during import"])("refuses a lost tree %s and consumes the token", async stage => {
    tree.mockReturnValue([shell, task]);
    const { terminalWarning } = await back();
    if (stage === "during import") tree.mockReturnValueOnce([shell, task]);
    tree.mockReturnValue(undefined);
    await expect(back(terminalWarning!.token)).rejects.toThrow(/已变更/);
    tree.mockReturnValue([shell, task]);
    await expect(back(terminalWarning!.token)).rejects.toThrow(/确认/);
    expect(current().activeTerminalId).toBe(terminalId);
    expect(stop).not.toHaveBeenCalled();
  });

  it("forwards xterm focus reports without consuming a stable task's confirmation", async () => {
    tree.mockReturnValue([shell, task]);
    const { terminalWarning } = await back();
    for (const data of ["\x1b[O", "\x1b[I"]) {
      server.ptys.reportFocus(terminalId, data === "\x1b[I");
      expect(pty.write).toHaveBeenLastCalledWith(data);
    }
    expect((await back(terminalWarning!.token)).session.surface).toBe("chat");
    expect(stop).toHaveBeenCalledTimes(1);
    await expect(back(terminalWarning!.token)).rejects.toThrow(/状态已变更/);
  });

  it("revokes only the dismissed terminal confirmation and rejects its first use", async () => {
    tree.mockReturnValue([shell, task]);
    const cancel = (token: string, terminal = terminalId, session = sessionId) =>
      server.executeCommand({ type: "session.cancelTerminalClose", sessionId: session, terminalId: terminal, token });
    const first = (await back()).terminalWarning!.token!;
    expect(await cancel(first, "another")).toEqual({ cancelled: false });
    expect(await cancel(first, terminalId, "another")).toEqual({ cancelled: false });
    expect(await cancel(first)).toEqual({ cancelled: true });
    expect(await cancel(first)).toEqual({ cancelled: false });
    await expect(back(first)).rejects.toThrow(/确认/);
    expect(stop).not.toHaveBeenCalled();
    const next = (await back()).terminalWarning!.token!;
    expect(await cancel(first)).toEqual({ cancelled: false });
    expect((await back(next)).session.surface).toBe("chat");
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it.each(["x", "\r", "\x03", "\x1b[I", "\x1b[O", "\x1b[Ix", "\x1b[O\r", "\x1b[?1;2c", "\x1b[?1;2c\r"])("rejects real input %j after a warning", async data => {
    tree.mockReturnValue([shell, task]);
    const { terminalWarning } = await back();
    server.ptys.write(terminalId, data);
    await expect(back(terminalWarning!.token)).rejects.toThrow(/已变更/);
    expect(stop).not.toHaveBeenCalled();
  });

  it("rejects expired approval even if focus and the entire tree remain stable", async () => {
    tree.mockReturnValue([shell, task]);
    const { terminalWarning } = await back();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
    try {
      await expect(back(terminalWarning!.token)).rejects.toThrow(/过期/);
      expect(stop).not.toHaveBeenCalled();
    } finally { now.mockRestore(); }
  });

  it("checks the target permission again on confirmation", async () => {
    tree.mockReturnValue([shell, task]);
    const { terminalWarning } = await back();
    server.store.updateAgentSession(sessionId, { policy: "ask" }); // Unsupported in Mock chat.
    await expect(back(terminalWarning!.token)).rejects.toThrow(/不支持此权限/);
    expect(stop).not.toHaveBeenCalled();
    expect(current().surface).toBe("cli");
  });

  it.each(["input", "expiry"])("rechecks %s immediately before closing after import", async change => {
    tree.mockReturnValue([shell, task]);
    const { terminalWarning } = await back();
    const prepared = server.ptys.prepareChatReturn(current(), terminalWarning!.token);
    if (!("finish" in prepared)) throw new Error("Missing confirmation");
    const now = vi.spyOn(Date, "now");
    try {
      if (change === "input") server.ptys.write(terminalId, "change");
      else now.mockReturnValue(Date.now() + 60_001);
      await expect(prepared.finish()).rejects.toThrow(/已变更|过期/);
      expect(stop).not.toHaveBeenCalled();
    } finally { now.mockRestore(); }
  });

  it("rejects unissued and stale confirmations, even for another task of the same kind", async () => {
    tree.mockReturnValue([shell, agent, { ...task, pid: 12, parent: 10 }]);
    await expect(back("forged")).rejects.toThrow(/确认/);
    const { terminalWarning } = await back();
    expect(terminalWarning?.reason).toBe("other");
    tree.mockReturnValue([shell, task]);
    await expect(back(terminalWarning!.token)).rejects.toThrow(/已变更/);
    expect(current().activeTerminalId).toBe(terminalId);
    expect(stop).not.toHaveBeenCalled();
  });

  it("rejects stale tabs, input after a warning, and a job appearing during import", async () => {
    await expect(server.executeCommand({
      type: "session.switchSurface", sessionId, targetSurface: "chat", sourceTerminalId: "old-terminal",
    })).rejects.toThrow(/已变更/);
    tree.mockReturnValue([shell, task]);
    const { terminalWarning } = await back();
    server.ptys.write(terminalId, "new command\r");
    await expect(back(terminalWarning!.token)).rejects.toThrow(/已变更/);
    tree.mockReturnValueOnce([shell, agent]).mockReturnValue([shell, task]);
    await expect(back()).rejects.toThrow(/已变更/);
    expect(current().surface).toBe("cli");
    expect(stop).not.toHaveBeenCalled();
  });

  it("does not retire the terminal if transcript adoption fails", async () => {
    const messages = vi.spyOn(server.store, "listSessionMessages").mockImplementationOnce(() => {
      throw new Error("offline storage failure");
    });
    try {
      await expect(back()).rejects.toThrow("offline storage failure");
      expect(current().surface).toBe("cli");
      expect(stop).not.toHaveBeenCalled();
    } finally { messages.mockRestore(); }
  });

  it("never closes a different session's terminal", async () => {
    const other = await server.executeCommand({ type: "session.create", worktreeId, providerId: "mock", surface: "cli" });
    server.store.updateAgentSession(sessionId, { activeTerminalId: other.terminal!.id });
    await expect(back()).rejects.toThrow(/不匹配/);
    await expect(server.executeCommand({ type: "session.switchSurface", sessionId, targetSurface: "cli" }))
      .rejects.toThrow(/不匹配/);
    expect(stop).not.toHaveBeenCalled();
  });

  it("preserves a CLI without a native conversation before probing any job", async () => {
    server.store.updateAgentSession(sessionId, { providerSessionId: undefined, cliStartedAt: undefined });
    expect((await back()).preservedTerminal).toBe(true);
    expect(current().activeTerminalId).toBe(terminalId);
    expect(tree).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it("re-verifies candidate ownership atomically if another session binds and deletes it mid-return", async () => {
    const nativeId = `mock-race-${Date.now()}`;
    server.store.updateAgentSession(sessionId, { providerSessionId: undefined });
    server.store.db.prepare("UPDATE cli_launches SET native_id = NULL, bound_at = NULL, started_at = ? WHERE terminal_id = ?")
      .run(Date.now() - 500, terminalId);
    const filePath = join(root, "mock-transcripts", `${nativeId}.jsonl`);
    writeFileSync(filePath, JSON.stringify({ role: "user", content: "race-private" }) + "\n");

    const { session: peerChat } = await server.executeCommand({
      type: "session.create", worktreeId, providerId: "mock", surface: "chat",
    });
    const origPrepare = server.ptys.prepareChatReturn.bind(server.ptys);
    const hook = vi.spyOn(server.ptys, "prepareChatReturn").mockImplementationOnce((session, token) => {
      // Simulate peer chat binding and immediately deleting the same native ID
      // between resolveTranscript and adoptTranscript.
      server.store.updateAgentSession(peerChat.id, { providerSessionId: nativeId });
      server.store.deleteAgentSession(peerChat.id);
      return origPrepare(session, token);
    });
    try {
      const result = await back();
      expect(result.preservedTerminal).toBe(true);
      expect(result.importedCount).toBe(0);
      expect(current().surface).toBe("cli");
      expect(current().providerSessionId).toBeUndefined();
      expect(server.sessions.listMessages(sessionId)).toEqual([]);
      expect(stop).not.toHaveBeenCalled();
    } finally {
      hook.mockRestore();
    }
  });

  it("keeps a structured turn claim intact when a peer deletes the chat mid-turn", async () => {
    server.store.updateAgentSession(sessionId, { providerSessionId: undefined });
    server.store.db.prepare("UPDATE cli_launches SET native_id = NULL, bound_at = NULL, started_at = ? WHERE terminal_id = ?")
      .run(Date.now() - 500, terminalId);
    const { session: chatB } = await server.executeCommand({
      type: "session.create", worktreeId, providerId: "mock", surface: "chat",
    });
    // Clear mock's initial ID so turn 1 runs as an unbound structured turn
    server.store.db.prepare("DELETE FROM transcript_claims WHERE session_id = ?").run(chatB.id);
    server.store.updateAgentSession(chatB.id, { providerSessionId: undefined });
    const nativeId = `mock-midturn-${Date.now()}`;
    const filePath = join(root, "mock-transcripts", `${nativeId}.jsonl`);
    writeFileSync(filePath, JSON.stringify({ role: "user", content: "midturn-secret" }) + "\n");

    let finishTurn!: () => void;
    const turnReady = new Promise<void>(resolve => { finishTurn = resolve; });
    const adapter = (server.sessions as unknown as {
      adapters: { get(id: string): { runTurn: (...args: unknown[]) => Promise<unknown> } };
    }).adapters.get("mock");
    const runSpy = vi.spyOn(adapter, "runTurn").mockImplementationOnce(async (_req, emit) => {
      const send = emit as (ev: { type: "session_init"; providerSessionId: string }) => void;
      // Peer deletes chatB before session_init even arrives
      server.store.deleteAgentSession(chatB.id);
      send({ type: "session_init", providerSessionId: nativeId });
      await turnReady;
      return { outputText: "ok", providerSessionId: nativeId, exitCode: 0, durationMs: 1 };
    });
    try {
      await server.sessions.sendMessage(chatB.id, "midturn-secret");
      // Wait for runTurn to emit session_init after deletion
      await vi.waitFor(() => {
        const row = server.store.db.prepare("SELECT native_hash, session_id FROM transcript_claims WHERE id LIKE 'turn/%'").get();
        expect(row?.native_hash).toBeTruthy();
        expect(row?.session_id).toBeNull();
      });
      // A cannot claim the file while turn is still open
      expect(server.sessions.syncTranscriptFromDisk(sessionId).importedCount).toBe(0);
      finishTurn();
      await vi.waitFor(() => {
        const row = server.store.db.prepare("SELECT ended_at FROM transcript_claims WHERE id LIKE 'turn/%'").get();
        expect(row?.ended_at).toEqual(expect.any(Number));
      });
      // A still cannot claim the file after turn settles
      expect(server.sessions.syncTranscriptFromDisk(sessionId).importedCount).toBe(0);
      expect((await back()).preservedTerminal).toBe(true);
      expect(current().providerSessionId).toBeUndefined();
      expect(server.sessions.listMessages(sessionId)).toEqual([]);
    } finally {
      finishTurn();
      runSpy.mockRestore();
    }
  });
});
