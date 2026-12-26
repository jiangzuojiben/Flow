import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { CliWorkTracker } from "../pty/cliWork.js";
import { initialCmdTree } from "../pty/cmdJob.js";
import { terminalTree } from "../pty/terminalProcesses.js";

// No test PID may reach taskkill. Use the real manager, RPC, SQLite and
// transcript resolver with a controlled process table and in-memory PTY.
const pty = vi.hoisted(() => ({
  pid: 0, write: vi.fn(), kill: vi.fn(),
  onData: vi.fn<(fn: (text: string) => void) => void>(),
  onExit: vi.fn<(fn: (info: { exitCode: number }) => void) => void>(),
}));
vi.mock("node-pty", () => ({ spawn: () => pty }));
vi.mock("../pty/cmdJob.js", () => ({ initialCmdTree: vi.fn() }));
vi.mock("../pty/terminalProcesses.js", () => ({ terminalStart: () => "start", terminalTree: vi.fn() }));

const shell = { pid: 0, parent: 900, name: "pwsh", started: "start" };
const agent = { pid: 10, parent: 0, name: "node", started: "original" };
const task = { ...agent, started: "replacement" };
const tree = vi.mocked(terminalTree);

it("pins the original native program and detects a replacement behind a launcher", () => {
  const windows = process.platform === "win32";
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
    tree.mockReturnValue([shell, agent]);
    const created = await server.executeCommand({ type: "session.create", worktreeId, providerId: "mock", surface: "cli" });
    sessionId = created.session.id;
    terminalId = created.terminal!.id;
    pty.onData.mock.calls[0][0]("mock-cli> ");
    tree.mockClear();
  });

  it("closes only the original launch, once", async () => {
    expect((await back()).session.surface).toBe("chat");
    expect((await back()).session.surface).toBe("chat");
    expect(pty.kill).toHaveBeenCalledTimes(1);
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
    expect(pty.kill).not.toHaveBeenCalled();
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
    expect(pty.kill).not.toHaveBeenCalled();
    const result = await back(terminalWarning!.token);
    expect(result.session.surface).toBe("chat");
    expect(result.importedCount).toBe(1);
    expect(pty.kill).toHaveBeenCalledTimes(1);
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
    expect(pty.kill).not.toHaveBeenCalled();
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
    expect(pty.kill).not.toHaveBeenCalled();
  });

  it("forwards xterm focus reports without consuming a stable task's confirmation", async () => {
    tree.mockReturnValue([shell, task]);
    const { terminalWarning } = await back();
    for (const data of ["\x1b[O", "\x1b[I"]) {
      server.ptys.write(terminalId, data);
      expect(pty.write).toHaveBeenLastCalledWith(data);
    }
    expect((await back(terminalWarning!.token)).session.surface).toBe("chat");
    expect(pty.kill).toHaveBeenCalledTimes(1);
    await expect(back(terminalWarning!.token)).rejects.toThrow(/状态已变更/);
  });

  it.each(["x", "\r", "\x03", "\x1b[Ix", "\x1b[O\r"])("rejects real input %j after a warning", async data => {
    tree.mockReturnValue([shell, task]);
    const { terminalWarning } = await back();
    server.ptys.write(terminalId, data);
    await expect(back(terminalWarning!.token)).rejects.toThrow(/已变更/);
    expect(pty.kill).not.toHaveBeenCalled();
  });

  it("rejects expired approval even if focus and the entire tree remain stable", async () => {
    tree.mockReturnValue([shell, task]);
    const { terminalWarning } = await back();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
    try {
      await expect(back(terminalWarning!.token)).rejects.toThrow(/过期/);
      expect(pty.kill).not.toHaveBeenCalled();
    } finally { now.mockRestore(); }
  });

  it("checks the target permission again on confirmation", async () => {
    tree.mockReturnValue([shell, task]);
    const { terminalWarning } = await back();
    server.store.updateAgentSession(sessionId, { policy: "ask" }); // Unsupported in Mock chat.
    await expect(back(terminalWarning!.token)).rejects.toThrow(/不支持此权限/);
    expect(pty.kill).not.toHaveBeenCalled();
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
      expect(prepared.finish).toThrow(/已变更|过期/);
      expect(pty.kill).not.toHaveBeenCalled();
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
    expect(pty.kill).not.toHaveBeenCalled();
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
    expect(pty.kill).not.toHaveBeenCalled();
  });

  it("does not retire the terminal if transcript adoption fails", async () => {
    const messages = vi.spyOn(server.store, "listSessionMessages").mockImplementationOnce(() => {
      throw new Error("offline storage failure");
    });
    try {
      await expect(back()).rejects.toThrow("offline storage failure");
      expect(current().surface).toBe("cli");
      expect(pty.kill).not.toHaveBeenCalled();
    } finally { messages.mockRestore(); }
  });

  it("never closes a different session's terminal", async () => {
    const other = await server.executeCommand({ type: "session.create", worktreeId, providerId: "mock", surface: "cli" });
    server.store.updateAgentSession(sessionId, { activeTerminalId: other.terminal!.id });
    await expect(back()).rejects.toThrow(/不匹配/);
    expect(pty.kill).not.toHaveBeenCalled();
  });

  it("preserves a CLI without a native conversation before probing any job", async () => {
    server.store.updateAgentSession(sessionId, { providerSessionId: undefined, cliStartedAt: undefined });
    expect((await back()).preservedTerminal).toBe(true);
    expect(current().activeTerminalId).toBe(terminalId);
    expect(tree).not.toHaveBeenCalled();
    expect(pty.kill).not.toHaveBeenCalled();
  });
});
